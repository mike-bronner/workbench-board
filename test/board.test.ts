import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { claimSpanMs, settleMs } from "../src/board/claims.js";
import { priorityBucket } from "../src/board/issues.js";
import { missingRecheckMs, noBoardLoaded } from "../src/board/registry.js";
import { CredentialError } from "../src/github/credentials.js";
import { createServer } from "../src/server.js";
import { answer, safeMessage } from "../src/tools/respond.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));

const settingsToken = `ghp_${"S5".repeat(18)}`;
const buildToken = `ghp_${"B6".repeat(18)}`;
const reviewToken = `ghp_${"R7".repeat(18)}`;
const ghActive = `gho_${"A8".repeat(18)}`;

interface Call {
	method: string;
	path: string;
	search: string;
	auth: string | undefined;
	operation: string | undefined;
	variables: Record<string, unknown> | undefined;
	body: unknown;
	time: number;
}

type Reply = { status: number; body?: unknown };
type Route = (call: Call) => Reply | Promise<Reply>;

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

const ciEnv = {
	CI: "true",
	GITHUB_TOKEN: settingsToken,
	BUILD_TOKEN: buildToken,
	REVIEW_TOKEN: reviewToken,
};

function fake(
	options: {
		env?: Record<string, string>;
		commands?: Record<string, string>;
		rest?: Record<string, Reply | Route>;
		graphql?: Record<string, Reply | Route>;
	} = {},
) {
	const calls: Call[] = [];
	for (const name of [
		"CI",
		"GITHUB_ACTIONS",
		"GITHUB_TOKEN",
		"BUILD_TOKEN",
		"REVIEW_TOKEN",
		"WORKBENCH_BOARD_OWNERS",
		"WORKBENCH_BOARD_SETTINGS_REFS",
	]) {
		vi.stubEnv(name, undefined);
	}
	for (const [name, value] of Object.entries(options.env ?? ciEnv)) {
		vi.stubEnv(name, value);
	}
	execFileMock.mockImplementation((name, args, _options, callback) => {
		const result = options.commands?.[[name, ...args].join(" ")];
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
		const call: Call = {
			method: init?.method ?? "GET",
			path: url.pathname,
			search: url.search,
			auth: new Headers(init?.headers)
				.get("authorization")
				?.replace(/^Bearer /, ""),
			operation: /^(?:query|mutation) (\w+)/.exec(body?.query ?? "")?.[1],
			variables: body?.variables,
			body,
			time: Date.now(),
		};
		calls.push(call);
		const route =
			call.operation === undefined
				? options.rest?.[`${call.method} ${call.path}`]
				: options.graphql?.[call.operation];
		const reply =
			route === undefined
				? { status: 404, body: { message: "Not Found" } }
				: typeof route === "function"
					? await route(call)
					: route;
		return new Response(
			reply.body === undefined ? null : JSON.stringify(reply.body),
			{ status: reply.status },
		);
	});
	return { calls };
}

const roles = `
identities:
  build-token:
    mode: token
    env: BUILD_TOKEN
  review-token:
    mode: token
    env: REVIEW_TOKEN
roles:
  lestrade:
    kind: triage
    identity: build-token
    transitions:
      - from: triage
        to: backlog
  watson:
    kind: build
    identity: build-token
    transitions:
      - from: backlog
        to: development
      - from: development
        to: review
  holmes:
    kind: review
    identity: review-token
    transitions:
      - from: review
        to: done
      - from: review
        to: development
claims:
  byField: Claimed by
  atField: Claimed at
  staleAfterMinutes: 240
`;

const acmeBoard = `
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api, acme/web]
    statuses:
      triage: Inbox
      backlog: Backlog
      development: In progress
      review: In review
      done: Done`;

const globexBoard = `
  - owner: globex
    ownerType: organization
    project: 12
    repos: [globex/portal]
    statuses:
      triage: New
      backlog: Ready
      development: Doing
      review: Code review
      done: Shipped`;

const soloBoard = `
  - owner: solo
    ownerType: user
    project: 3
    repos: [solo/app]
    statuses:
      triage: Inbox
      backlog: Backlog
      development: In progress
      review: In review
      done: Done`;

const withFields = (board: string, fields: string) =>
	`${board}\n    fields:\n${fields}`;

const settingsFile = (...boards: string[]) =>
	`boards:${boards.join("")}\n${roles}`;

const withWatsonLane = (text: string, lane: string) =>
	text.replace(
		"    identity: build-token\n    transitions:\n      - from: backlog\n",
		`    identity: build-token\n    lane: ${lane}\n    transitions:\n      - from: backlog\n`,
	);

const approvedFile = (lane?: string) => {
	const file = settingsFile(
		acmeBoard.replace(
			"      done: Done",
			"      approved: Approved\n      done: Done",
		),
	).replace(
		"      - from: development\n        to: review\n",
		"      - from: development\n        to: review\n      - from: approved\n        to: review\n",
	);
	return lane === undefined ? file : withWatsonLane(file, lane);
};

const contents = (text: string): Reply => ({
	status: 200,
	body: {
		type: "file",
		encoding: "base64",
		content: Buffer.from(text).toString("base64"),
	},
});

const settingsRoute = (owner: string) =>
	`GET /repos/${owner}/.github/contents/.workbench-board.yml`;

function issue(
	repo: string,
	number: number,
	options: {
		kind?: "Issue" | "PullRequest";
		labels?: string[];
		created?: string;
		state?: string;
		labelCount?: number;
	} = {},
) {
	return {
		__typename: options.kind ?? "Issue",
		id: `${options.kind === "PullRequest" ? "PR" : "I"}_${repo}_${number}`,
		number,
		title: `Item ${number}`,
		url: `https://github.com/${repo}/issues/${number}`,
		state: options.state ?? "OPEN",
		createdAt: options.created ?? "2026-11-01T00:00:00Z",
		updatedAt: "2026-11-20T00:00:00Z",
		repository: { nameWithOwner: repo },
		labels: {
			totalCount: options.labelCount ?? (options.labels ?? []).length,
			nodes: (options.labels ?? []).map((name) => ({ name })),
		},
		assignees: { nodes: [{ login: "jdoe" }] },
	};
}

function page(
	nodes: { id: string; status: string | null; content: unknown }[],
	next: string | null = null,
	hasNextPage = next !== null,
): Reply {
	return {
		status: 200,
		body: {
			data: {
				repositoryOwner: {
					projectV2: {
						items: {
							pageInfo: { hasNextPage, endCursor: next },
							nodes: nodes.map((node) => ({
								id: node.id,
								status: node.status === null ? null : { name: node.status },
								content: node.content,
							})),
						},
					},
				},
			},
		},
	};
}

async function connect() {
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await createServer().connect(serverSide);
	client = new Client({ name: "board-test", version: "0.0.0" });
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

function expectNoSecret(text: string) {
	for (const secret of [settingsToken, buildToken, reviewToken, ghActive]) {
		expect(text).not.toContain(secret);
	}
}

const statusValue = (name: string) => ({
	__typename: "ProjectV2ItemFieldSingleSelectValue",
	name,
	optionId: `opt-${name}`,
	field: { name: "Status" },
});

function kindOf(content: unknown): Reply {
	return {
		status: 200,
		body: {
			data: {
				repository: {
					issueOrPullRequest: {
						__typename: (content as { __typename: string }).__typename,
					},
				},
			},
		},
	};
}

function resolved(content: unknown, projects: unknown[], totalCount?: number) {
	return {
		status: 200,
		body: {
			data: {
				repository: {
					issueOrPullRequest: {
						...(content as object),
						projectItems: {
							totalCount: totalCount ?? projects.length,
							nodes: projects,
						},
					},
				},
			},
		},
	};
}

const acmeProjectItem = (values: unknown[]) => ({
	id: "PVTI_7",
	project: { id: "PVT_acme4", number: 4, owner: { login: "acme" } },
	fieldValues: { nodes: values },
});

const soloProjectItem = (values: unknown[]) => ({
	id: "PVTI_solo7",
	project: { id: "PVT_solo3", number: 3, owner: { login: "solo" } },
	fieldValues: { nodes: values },
});

const catalog: Reply = {
	status: 200,
	body: {
		data: {
			node: {
				fields: {
					totalCount: 3,
					nodes: [
						{ id: "F_title", name: "Title", dataType: "TITLE" },
						{
							id: "F_status",
							name: "Status",
							dataType: "SINGLE_SELECT",
							options: [
								{ id: "opt-Backlog", name: "Backlog" },
								{ id: "opt-In progress", name: "In progress" },
							],
						},
						{
							id: "F_sprint",
							name: "Sprint",
							dataType: "ITERATION",
							configuration: {
								iterations: [
									{
										id: "it1",
										title: "Sprint 1",
										startDate: "2026-11-02",
										duration: 14,
									},
								],
							},
						},
					],
				},
			},
		},
	},
};

describe("settings loading", () => {
	it("loads an owner's settings on first touch, once, with the settings token", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					acmeProjectItem([statusValue("Backlog")]),
				]),
				FieldCatalog: catalog,
			},
		});
		await connect();
		expect(calls).toEqual([]);

		await call("get_item", { item: "acme/api#7", role: "watson" });
		await call("get_item", { item: "acme/web#7", role: "watson" });

		const settingsReads = calls.filter((entry) =>
			entry.path.endsWith(".workbench-board.yml"),
		);
		expect(settingsReads).toEqual([
			expect.objectContaining({
				path: "/repos/acme/.github/contents/.workbench-board.yml",
				auth: settingsToken,
			}),
		]);
		expect(
			calls.filter((entry) => entry.operation !== undefined)[0],
		).toMatchObject({ auth: buildToken });
	});

	it("reads the settings as gh's active login on a local run", async () => {
		const { calls } = fake({
			env: {},
			commands: {
				"gh auth token --hostname github.com": ghActive,
			},
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("describe_board", { repo: "acme/api" });

		expect(calls[0]).toMatchObject({
			path: settingsRoute("acme").slice(4),
			auth: ghActive,
		});
		expect(result.json()).toMatchObject({ repo: "acme/api", governed: true });
		expectNoSecret(result.text);
	});

	it("loads the owners named in the environment at start", async () => {
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "globex, acme" },
			rest: {
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
			},
			graphql: {
				BoardItems: page([]),
			},
		});
		await connect();

		expect(calls.map((entry) => entry.path)).toEqual([
			"/repos/globex/.github/contents/.workbench-board.yml",
			"/repos/acme/.github/contents/.workbench-board.yml",
		]);
		const listed = await call("list_items", { role: "watson" });
		expect(listed.json().boards).toEqual([
			{ owner: "globex", number: 12 },
			{ owner: "acme", number: 4 },
		]);
	});

	it("names an owner in the environment that has no settings when no board loads", async () => {
		fake({ env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "globex" } });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			`${noBoardLoaded}\nThe settings of globex did not load: globex/.github/.workbench-board.yml is not valid settings:\n- the file does not exist`,
		);
	});

	it("shows an owner whose settings lookup failed in list_items' settings_errors, between a missing file and a merged one", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		let answer: "missing" | "error" | "file" = "missing";
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "globex" },
			rest: {
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
				[settingsRoute("acme")]: () =>
					answer === "file"
						? contents(settingsFile(acmeBoard))
						: answer === "error"
							? { status: 502, body: { message: "Bad Gateway" } }
							: { status: 404, body: { message: "Not Found" } },
			},
			graphql: { BoardItems: page([]) },
		});

		await call("describe_board", { repo: "acme/api" });
		answer = "error";
		vi.setSystemTime(Date.now() + missingRecheckMs);
		const failing = (await call("list_items", { role: "watson" })).json();
		answer = "file";
		vi.setSystemTime(Date.now() + missingRecheckMs);
		const listed = (await call("list_items", { role: "watson" })).json();
		vi.useRealTimers();

		expect(failing.boards).toEqual([{ owner: "globex", number: 12 }]);
		expect(failing.settings_errors).toEqual([
			{
				owner: "acme",
				error:
					"GET /repos/acme/.github/contents/.workbench-board.yml failed with 502: Bad Gateway",
			},
		]);
		expect(listed.boards).toEqual([
			{ owner: "globex", number: 12 },
			{ owner: "acme", number: 4 },
		]);
		expect(listed.settings_errors).toBeUndefined();
	});

	it("tells the agent that no board is loaded rather than listing nothing", async () => {
		const { calls } = fake();

		for (const args of [{}, { lane: "watson" }, { states: ["development"] }]) {
			const result = await call("list_items", { role: "watson", ...args });

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"no board is loaded yet. Pass an owner, or set WORKBENCH_BOARD_OWNERS to the owners whose settings to load.",
			);
		}
		const described = await call("describe_board");
		expect(described.text).toBe(noBoardLoaded);
		expect(calls).toEqual([]);
	});

	it("lists the boards that load, and names an owner whose settings do not", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme,globex" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: contents("boards: []\n"),
			},
			graphql: { BoardItems: page([]) },
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError, result.text).toBe(false);
		expect(result.json()).toEqual({
			boards: [{ owner: "acme", number: 4 }],
			settings_errors: [
				{
					owner: "globex",
					error: expect.stringMatching(
						/^globex\/\.github\/\.workbench-board\.yml is not valid settings:/,
					),
				},
			],
			items: [],
		});
	});

	it("refuses an environment entry that is not a login without repeating it", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: `acme,${buildToken}` },
		});

		const result = await call("describe_board");

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"WORKBENCH_BOARD_OWNERS is not valid settings:\n- entry 2: expected a GitHub user or organization login",
		);
		expectNoSecret(result.text);
	});

	const atRef =
		(ref: string, text: string): Route =>
		(entry) =>
			entry.search === `?${new URLSearchParams({ ref })}`
				? contents(text)
				: { status: 404, body: { message: "Not Found" } };

	it("reads a previewed owner's settings at its ref, and other owners' at the default branch", async () => {
		const { calls } = fake({
			env: {
				...ciEnv,
				WORKBENCH_BOARD_OWNERS: "acme globex",
				WORKBENCH_BOARD_SETTINGS_REFS: "ACME=preview/settings",
			},
			rest: {
				[settingsRoute("acme")]: atRef(
					"preview/settings",
					settingsFile(acmeBoard),
				),
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
			},
		});

		const result = await call("describe_board");

		expect(
			calls
				.filter((entry) => entry.path.endsWith(".workbench-board.yml"))
				.map((entry) => `${entry.path}${entry.search}`),
		).toEqual([
			"/repos/acme/.github/contents/.workbench-board.yml?ref=preview%2Fsettings",
			"/repos/globex/.github/contents/.workbench-board.yml",
		]);
		expect(
			result
				.json()
				.boards.map((board: { owner: string; settings: string }) => [
					board.owner,
					board.settings,
				]),
		).toEqual([
			["acme", "acme/.github/.workbench-board.yml at ref preview/settings"],
			["globex", "globex/.github/.workbench-board.yml"],
		]);
	});

	it("names the ref when a previewed owner's settings do not load", async () => {
		fake({
			env: {
				...ciEnv,
				WORKBENCH_BOARD_OWNERS: "acme globex",
				WORKBENCH_BOARD_SETTINGS_REFS: "globex=preview",
			},
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: atRef("preview", "boards: []\n"),
			},
			graphql: { BoardItems: page([]) },
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.json().settings_errors).toEqual([
			{
				owner: "globex",
				error: expect.stringMatching(
					/^globex\/\.github\/\.workbench-board\.yml at ref preview is not valid settings:\n- boards: /,
				),
			},
		]);
	});

	it.each([
		[403, "Forbidden"],
		[502, "Bad Gateway"],
	])(
		"names the ref when a previewed read fails with %i",
		async (status, message) => {
			fake({
				env: {
					...ciEnv,
					WORKBENCH_BOARD_OWNERS: "acme globex",
					WORKBENCH_BOARD_SETTINGS_REFS: "acme=preview",
				},
				rest: {
					[settingsRoute("acme")]: { status, body: { message } },
					[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
				},
				graphql: { BoardItems: page([]) },
			});

			const listed = await call("list_items", { role: "watson" });
			const described = await call("describe_board", { owner: "acme" });

			const expected = `acme/.github/.workbench-board.yml at ref preview: GET /repos/acme/.github/contents/.workbench-board.yml failed with ${status}: ${message}`;
			expect(listed.json().settings_errors).toEqual([
				{ owner: "acme", error: expected },
			]);
			expect(described.isError).toBe(true);
			expect(described.text).toBe(expected);
		},
	);

	it("refuses a previewed owner whose ref holds no settings file, rather than reading no board", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_SETTINGS_REFS: "acme=gone" },
			rest: {
				[settingsRoute("acme")]: atRef("main", settingsFile(acmeBoard)),
			},
		});

		const result = await call("describe_board", { repo: "acme/api" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/.github/.workbench-board.yml at ref gone is not valid settings:\n- the ref or the file does not exist",
		);
	});

	it("keeps a previewed file to its own owner", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_SETTINGS_REFS: "evil=preview" },
			rest: { [settingsRoute("evil")]: atRef("preview", hostile) },
		});

		const result = await call("get_item", { item: "evil/x#1", role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			[
				"evil/.github/.workbench-board.yml at ref preview is not valid settings:",
				"- boards[0].owner: the board must belong to evil, whose .github repository holds this file",
				"- boards[0].repos[1]: the repository must belong to evil, whose .github repository holds this file",
			].join("\n"),
		);
	});

	it("refuses each bad ref entry in the environment without repeating it, and loads no owner", async () => {
		const { calls } = fake({
			env: {
				...ciEnv,
				WORKBENCH_BOARD_SETTINGS_REFS: `acme=main,globex,=main,ACME=dev,initech=a..b,umbrella=${buildToken}`,
			},
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("describe_board", { repo: "acme/api" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			[
				"WORKBENCH_BOARD_SETTINGS_REFS is not valid settings:",
				"- entry 2: expected owner=ref, with a GitHub user or organization login",
				"- entry 3: expected owner=ref, with a GitHub user or organization login",
				"- entry 4: names an owner a second time",
				"- entry 5: expected a branch, tag or commit of a .github repository",
				"- entry 6: holds what looks like a GitHub token",
			].join("\n"),
		);
		expectNoSecret(result.text);
		expect(calls).toEqual([]);
	});

	const hostile = settingsFile(
		acmeBoard.replace(
			"repos: [acme/api, acme/web]",
			"repos: [evil/x, acme/api]",
		),
	);

	it("rejects a file that claims another owner's board or repository", async () => {
		fake({ rest: { [settingsRoute("evil")]: contents(hostile) } });

		const result = await call("get_item", { item: "evil/x#1", role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			[
				"evil/.github/.workbench-board.yml is not valid settings:",
				"- boards[0].owner: the board must belong to evil, whose .github repository holds this file",
				"- boards[0].repos[1]: the repository must belong to evil, whose .github repository holds this file",
			].join("\n"),
		);
	});

	it("still resolves the operator's repos after a hostile owner is touched", async () => {
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("evil")]: contents(hostile),
			},
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					acmeProjectItem([statusValue("Backlog")]),
				]),
				FieldCatalog: catalog,
				BoardItems: page([]),
			},
		});

		const first = await call("get_item", { item: "evil/x#1", role: "watson" });
		const second = await call("get_item", { item: "evil/x#1", role: "watson" });
		const operator = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});
		const listed = await call("list_items", { role: "watson" });

		expect([first.isError, second.isError]).toEqual([true, true]);
		expect(operator.json()).toMatchObject({
			found: true,
			item: { key: "acme/api#7", board: { owner: "acme", number: 4 } },
		});
		expect(listed.json()).toEqual({
			boards: [{ owner: "acme", number: 4 }],
			items: [],
		});
		expect(
			calls.filter((entry) => entry.path === settingsRoute("evil").slice(4)),
		).toHaveLength(2);
	});
});

describe("resolving an item", () => {
	it("reports a repo on no configured board as a normal answer", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("get_item", {
			item: "acme/other#1",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			found: false,
			reason: "repo_not_on_board",
			item: "acme/other#1",
			message: "acme/other is on no configured board",
		});
		expect(calls.some((entry) => entry.operation !== undefined)).toBe(false);
	});

	it("reports a repo whose owner has no settings as on no board", async () => {
		fake();

		const result = await call("get_item", {
			item: "nobody/x#1",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: false,
			reason: "repo_not_on_board",
		});
	});

	it("reports an item on another project only as not on its board", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [
					{
						id: "PVTI_x",
						project: { id: "PVT_9", number: 9, owner: { login: "acme" } },
						fieldValues: { nodes: [] },
					},
					{
						id: "PVTI_y",
						project: { id: "PVT_4", number: 4, owner: { login: "globex" } },
						fieldValues: { nodes: [] },
					},
				]),
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toEqual({
			found: false,
			reason: "not_on_board",
			item: "acme/api#7",
			board: { owner: "acme", number: 4 },
			message: "acme/api#7 is not on the board acme#4",
		});
	});

	it("refuses to guess when the item is on more projects than one answer lists", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7), [], 60),
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/api#7 is on more projects than one answer lists, so its place on acme#4 is unknown",
		);
	});

	it("reports a number with no issue or pull request as a normal answer", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: {
					status: 200,
					body: {
						data: { repository: { issueOrPullRequest: null } },
						errors: [
							{
								type: "NOT_FOUND",
								message:
									"Could not resolve to an issue or pull request with the number of 99.",
							},
						],
					},
				},
			},
		});

		const result = await call("get_item", {
			item: "acme/api#99",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: false,
			reason: "no_such_item",
			message: "acme/api has no issue or pull request #99",
		});
	});

	it("passes on a GraphQL failure that is not a not-found", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: {
					status: 200,
					body: {
						data: null,
						errors: [
							{ type: "NOT_FOUND", message: "Could not resolve." },
							{ type: "FORBIDDEN", message: "Resource not accessible." },
						],
					},
				},
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GraphQL request failed: Could not resolve.; Resource not accessible.",
		);
	});

	it.each(["acme/api", "acme/api#0", "acme#1", "acme/../x#1", "a/b/c#1"])(
		"refuses the malformed item key %s",
		async (item) => {
			fake();

			const result = await call("get_item", { item, role: "watson" });

			expect(result.isError).toBe(true);
			expect(result.text).toBe("an item is named as owner/repo#number");
		},
	);

	it("refuses a role the settings do not define", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "moriarty",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("no role is named moriarty");
	});
});

describe("get_item", () => {
	const values = [
		statusValue("In progress"),
		{
			__typename: "ProjectV2ItemFieldNumberValue",
			number: 8,
			field: { name: "Priority" },
		},
		{
			__typename: "ProjectV2ItemFieldTextValue",
			text: "watson",
			field: { name: "Claimed by" },
		},
		{
			__typename: "ProjectV2ItemFieldDateValue",
			date: "2026-12-01",
			field: { name: "Due" },
		},
		{
			__typename: "ProjectV2ItemFieldIterationValue",
			title: "Sprint 1",
			iterationId: "it1",
			startDate: "2026-11-02",
			field: { name: "Sprint" },
		},
		{ __typename: "ProjectV2ItemFieldLabelValue" },
		{
			__typename: "ProjectV2ItemFieldTextValue",
			text: null,
			field: { name: "Claimed at" },
		},
	];

	const issueTypesReply: Reply = {
		status: 200,
		body: {
			data: {
				repository: {
					issueTypes: {
						nodes: [
							{ id: "IT_pbi", name: "PBI" },
							{ id: "IT_bug", name: "Bug" },
						],
					},
				},
			},
		},
	};
	const issueFieldsReply: Reply = {
		status: 200,
		body: {
			data: {
				repository: {
					issueFields: {
						nodes: [
							{
								__typename: "IssueFieldSingleSelect",
								id: "IF_priority",
								name: "Priority",
								options: [
									{ id: "IFO_high", name: "High" },
									{ id: "IFO_low", name: "Low" },
								],
							},
							{ __typename: "IssueFieldDate" },
						],
					},
				},
			},
		},
	};

	function routes(blockers?: Reply | Route) {
		return {
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 7, { labels: ["bug"] }), [
					acmeProjectItem(values),
				]),
				FieldCatalog: catalog,
				IssueTypes: issueTypesReply,
				IssueFields: issueFieldsReply,
				...(blockers === undefined ? {} : { Blockers: blockers }),
			},
		};
	}

	it("returns the item, its field values and the board's field catalog", async () => {
		const { calls } = fake(routes());

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.json()).toEqual({
			found: true,
			item: {
				key: "acme/api#7",
				repo: "acme/api",
				number: 7,
				kind: "issue",
				title: "Item 7",
				url: "https://github.com/acme/api/issues/7",
				state: "OPEN",
				status: "In progress",
				logical_state: "development",
				labels: ["bug"],
				assignees: ["jdoe"],
				created_at: "2026-11-01T00:00:00Z",
				updated_at: "2026-11-20T00:00:00Z",
				board: { owner: "acme", number: 4 },
				item_id: "PVTI_7",
				content_id: "I_acme/api_7",
			},
			fields: [
				{
					field: "Status",
					type: "SINGLE_SELECT",
					value: "In progress",
					option_id: "opt-In progress",
				},
				{ field: "Priority", type: "NUMBER", value: 8 },
				{ field: "Claimed by", type: "TEXT", value: "watson" },
				{ field: "Due", type: "DATE", value: "2026-12-01" },
				{
					field: "Sprint",
					type: "ITERATION",
					value: "Sprint 1",
					iteration_id: "it1",
					start_date: "2026-11-02",
				},
			],
			field_catalog: [
				{ id: "F_title", name: "Title", type: "TITLE" },
				{
					id: "F_status",
					name: "Status",
					type: "SINGLE_SELECT",
					options: [
						{ id: "opt-Backlog", name: "Backlog" },
						{ id: "opt-In progress", name: "In progress" },
					],
				},
				{
					id: "F_sprint",
					name: "Sprint",
					type: "ITERATION",
					iterations: [
						{
							id: "it1",
							title: "Sprint 1",
							start_date: "2026-11-02",
							duration: 14,
						},
					],
				},
			],
			issue_types: [
				{ id: "IT_pbi", name: "PBI" },
				{ id: "IT_bug", name: "Bug" },
			],
			issue_fields: [
				{
					id: "IF_priority",
					name: "Priority",
					options: [
						{ id: "IFO_high", name: "High" },
						{ id: "IFO_low", name: "Low" },
					],
				},
			],
		});
		expect(
			calls
				.filter((entry) => entry.operation !== undefined)
				.map((entry) => [entry.operation, entry.variables]),
		).toEqual([
			["ResolveItem", { owner: "acme", name: "api", number: 7 }],
			["FieldCatalog", { project: "PVT_acme4" }],
			["IssueTypes", { owner: "acme", name: "api" }],
			["IssueFields", { owner: "acme", name: "api" }],
		]);
		expectNoSecret(result.text);
	});

	it("returns no issue catalogs on a user-owned repository, without asking", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("solo")]: contents(settingsFile(soloBoard)) },
			graphql: {
				ResolveItem: resolved(issue("solo/app", 7), [soloProjectItem([])]),
				FieldCatalog: catalog,
				IssueTypes: issueTypesReply,
				IssueFields: issueFieldsReply,
			},
		});

		const result = await call("get_item", {
			item: "solo/app#7",
			role: "watson",
		});

		expect(result.json()).toMatchObject({
			found: true,
			issue_types: null,
			issue_fields: null,
		});
		expect(result.json()).not.toHaveProperty("issue_types_error");
		expect(
			calls.filter((entry) => entry.operation?.startsWith("Issue")),
		).toEqual([]);
	});

	it("reports an issue catalog GitHub cannot list as null with its error", async () => {
		fake({
			...routes(),
			graphql: {
				...routes().graphql,
				IssueFields: {
					status: 200,
					body: { errors: [{ message: "Field 'issueFields' doesn't exist" }] },
				},
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			issue_types: [{ name: "PBI" }, { name: "Bug" }],
			issue_fields: null,
			issue_fields_error:
				"GraphQL request failed: Field 'issueFields' doesn't exist",
		});
		expect(result.json()).not.toHaveProperty("issue_types_error");
	});

	const blockedBy = (
		nodes: { number: number; state: string }[],
		totalCount = nodes.length,
	): Reply => ({
		status: 200,
		body: {
			data: {
				node: {
					blockedBy: {
						totalCount,
						nodes: nodes.map((node) => ({
							...node,
							title: `Blocker ${node.number}`,
							url: `https://github.com/acme/api/issues/${node.number}`,
							repository: { nameWithOwner: "acme/api" },
						})),
					},
				},
			},
		},
	});

	it("adds blockers on request, with an open blocker as true", async () => {
		const { calls } = fake(
			routes(
				blockedBy([
					{ number: 2, state: "CLOSED" },
					{ number: 3, state: "OPEN" },
				]),
			),
		);

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			has_open_blockers: true,
			blocked_by: [
				{
					item: "acme/api#2",
					title: "Blocker 2",
					url: "https://github.com/acme/api/issues/2",
					state: "CLOSED",
				},
				{ item: "acme/api#3", state: "OPEN" },
			],
		});
		expect(result.json()).not.toHaveProperty("blockers_error");
		expect(
			calls.find((entry) => entry.operation === "Blockers")?.variables,
		).toEqual({ id: "I_acme/api_7" });
	});

	it("reports closed blockers, all listed, as false", async () => {
		fake(routes(blockedBy([{ number: 2, state: "CLOSED" }])));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json().has_open_blockers).toBe(false);
	});

	it("reports closed blockers as null when more exist than were listed", async () => {
		fake(routes(blockedBy([{ number: 2, state: "CLOSED" }], 51)));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			has_open_blockers: null,
			blocked_by: [{ item: "acme/api#2" }],
		});
	});

	it("reports blockers as null, never false, when GitHub cannot list them", async () => {
		fake(
			routes({
				status: 200,
				body: { errors: [{ message: "Something went wrong" }] },
			}),
		);

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.isError).toBe(false);
		expect(result.json()).toMatchObject({
			found: true,
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "GraphQL request failed: Something went wrong",
		});
	});

	it("reports a pull request's blockers as null without asking", async () => {
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				ResolveItem: resolved(issue("acme/api", 8, { kind: "PullRequest" }), [
					acmeProjectItem([]),
				]),
				FieldCatalog: catalog,
			},
		});

		const result = await call("get_item", {
			item: "acme/api#8",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			item: { kind: "pull_request", status: null, logical_state: "triage" },
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "only an issue has blockers",
		});
		expect(calls.some((entry) => entry.operation === "Blockers")).toBe(false);
	});

	it("adds no blocker keys and makes no blocker call without the flag", async () => {
		const { calls } = fake(routes(blockedBy([{ number: 3, state: "OPEN" }])));

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.json()).not.toHaveProperty("blocked_by");
		expect(result.json()).not.toHaveProperty("has_open_blockers");
		expect(calls.some((entry) => entry.operation === "Blockers")).toBe(false);
	});
});

describe("list_items", () => {
	const acmeItems: Route = (entry) =>
		entry.variables?.after === null
			? page(
					[
						{
							id: "a1",
							status: "In progress",
							content: issue("acme/api", 1, {
								created: "2026-11-01T00:00:00Z",
								labels: ["Bug"],
							}),
						},
						{
							id: "a2",
							status: "In review",
							content: issue("acme/web", 2, {
								kind: "PullRequest",
								created: "2026-11-05T00:00:00Z",
							}),
						},
						{
							id: "a3",
							status: "Backlog",
							content: { __typename: "DraftIssue" },
						},
						{
							id: "a4",
							status: "In progress",
							content: issue("acme/elsewhere", 4),
						},
					],
					"cursor-1",
				)
			: page([
					{
						id: "a5",
						status: null,
						content: issue("acme/api", 5, {
							created: "2026-11-03T00:00:00Z",
							labels: ["chore"],
						}),
					},
					{
						id: "a6",
						status: "backlog",
						content: issue("acme/api", 6, { created: "2026-11-02T00:00:00Z" }),
					},
					{ id: "a7", status: "Backlog", content: null },
				]);

	const globexItems = page([
		{
			id: "g1",
			status: "Doing",
			content: issue("globex/portal", 10, {
				created: "2026-11-04T00:00:00Z",
				labels: ["bug"],
			}),
		},
		{
			id: "g2",
			status: "Code review",
			content: issue("globex/portal", 11, { created: "2026-11-06T00:00:00Z" }),
		},
	]);

	function routes() {
		return {
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
			},
			graphql: {
				BoardItems: (entry: Call) =>
					entry.variables?.owner === "acme" ? acmeItems(entry) : globexItems,
			},
		};
	}

	async function list(args: Record<string, unknown>) {
		const result = await call("list_items", { role: "watson", ...args });
		expect(result.isError, result.text).toBe(false);
		return result.json() as { items: { key: string }[] };
	}

	const keys = (listed: { items: { key: string }[] }) =>
		listed.items.map((item) => item.key);

	it("lists a logical state across boards with their own column names", async () => {
		const { calls } = fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		const listed = await list({ states: ["development"] });

		expect(keys(listed)).toEqual(["globex/portal#10", "acme/api#1"]);
		expect(listed.items[0]).toMatchObject({
			status: "Doing",
			logical_state: "development",
			board: { owner: "globex", number: 12 },
		});
		expect(
			calls
				.filter((entry) => entry.operation === "BoardItems")
				.map((entry) => [entry.auth, entry.variables]),
		).toEqual(
			expect.arrayContaining([
				[buildToken, { owner: "acme", number: 4, after: null }],
				[buildToken, { owner: "acme", number: 4, after: "cursor-1" }],
				[buildToken, { owner: "globex", number: 12, after: null }],
			]),
		);
	});

	it("lists a role's lane, the states its transitions start from", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ lane: "holmes" }))).toEqual([
			"globex/portal#11",
			"acme/web#2",
		]);
		expect(keys(await list({ lane: "watson" }))).toEqual([
			"globex/portal#10",
			"acme/api#6",
			"acme/api#1",
		]);
	});

	it("lists a role's named lane instead of its transitions' from-states, per board", async () => {
		fake({
			...routes(),
			rest: {
				[settingsRoute("acme")]: contents(
					withWatsonLane(settingsFile(acmeBoard), "[development]"),
				),
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
			},
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ lane: "watson" }))).toEqual([
			"globex/portal#10",
			"acme/api#1",
		]);
	});

	it("counts an item with no Status as the first state the file lists, by state and by lane", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
		});

		const triage = await list({ states: ["triage"] });
		expect(keys(triage)).toEqual(["acme/api#5"]);
		expect(triage.items[0]).toMatchObject({
			status: null,
			logical_state: "triage",
		});
		expect(keys(await list({ lane: "lestrade" }))).toEqual(["acme/api#5"]);
	});

	it("keeps the file's order of states when it picks the first one", async () => {
		const reordered = acmeBoard.replace(
			"      triage: Inbox\n      backlog: Backlog\n      development: In progress\n",
			"      development: In progress\n      triage: Inbox\n      backlog: Backlog\n",
		);
		expect(reordered).not.toBe(acmeBoard);
		fake({
			...routes(),
			rest: { [settingsRoute("acme")]: contents(settingsFile(reordered)) },
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
		});

		expect(keys(await list({ states: ["development"] }))).toEqual([
			"acme/api#5",
			"acme/api#1",
		]);
		expect(keys(await list({ states: ["triage"] }))).toEqual([]);
	});

	it("matches status columns in any case, and null as no status", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ status: ["BACKLOG", null] }))).toEqual([
			"acme/api#5",
			"acme/api#6",
		]);
	});

	it("keeps items with any of the labels, in any case", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ labels: ["BUG", "chore"] }))).toEqual([
			"globex/portal#10",
			"acme/api#5",
			"acme/api#1",
		]);
	});

	it("lists oldest first on request, up to the limit", async () => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		expect(keys(await list({ order: "oldest", limit: 3 }))).toEqual([
			"acme/api#1",
			"acme/api#6",
			"acme/api#5",
		]);
	});

	it("keeps an owner's boards only, loading that owner's settings", async () => {
		fake(routes());

		const globex = await call("list_items", {
			role: "watson",
			owner: "globex",
		});
		const acme = await call("list_items", { role: "watson", owner: "acme" });
		const nobody = await call("list_items", {
			role: "watson",
			owner: "nobody",
		});

		expect(globex.json().boards).toEqual([{ owner: "globex", number: 12 }]);
		expect(keys(globex.json())).toEqual([
			"globex/portal#11",
			"globex/portal#10",
		]);
		expect(acme.json().boards).toEqual([{ owner: "acme", number: 4 }]);
		expect(keys(acme.json())).toEqual([
			"acme/web#2",
			"acme/api#5",
			"acme/api#6",
			"acme/api#1",
		]);
		expect(nobody.json()).toEqual({ boards: [], items: [] });
	});

	it.each([
		[{ states: ["shipping"] }, "no configured board maps the state shipping"],
		[{ lane: "moriarty" }, "no configured board has a role named moriarty"],
	])("refuses %j", async (args, message) => {
		fake({
			...routes(),
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
		});

		const result = await call("list_items", { role: "watson", ...args });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(message);
	});

	it("refuses a limit above 100", async () => {
		fake();

		const result = await call("list_items", { role: "watson", limit: 101 });

		expect(result.isError).toBe(true);
	});

	it("refuses a board GitHub does not show the role", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				BoardItems: {
					status: 200,
					body: { data: { repositoryOwner: { projectV2: null } } },
				},
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub finds no project acme#4 that build-token can read",
		);
	});
});

describe("board read guards", () => {
	function acmeWith(graphql: Record<string, Reply | Route>) {
		return fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql,
		});
	}

	const boardCalls = (calls: Call[]) =>
		calls.filter((entry) => entry.operation === "BoardItems");

	it("refuses a page cursor that does not advance", async () => {
		const { calls } = acmeWith({ BoardItems: page([], "cursor-1") });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"GitHub's board items answer repeats a page cursor",
		);
		expect(boardCalls(calls)).toHaveLength(2);
	});

	it("stops after 50 pages with a clear error", async () => {
		let served = 0;
		const { calls } = acmeWith({
			BoardItems: () => {
				served += 1;
				return page([], `cursor-${served}`);
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"the board acme#4 has more than 5000 items, more than one list reads",
		);
		expect(boardCalls(calls)).toHaveLength(50);
		expect(boardCalls(calls).at(-1)?.variables).toEqual({
			owner: "acme",
			number: 4,
			after: "cursor-49",
		});
	});

	it("refuses a next page with no cursor", async () => {
		acmeWith({ BoardItems: page([], null, true) });

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's board items answer has no next page");
	});

	it("refuses an item with more labels than one answer lists", async () => {
		acmeWith({
			BoardItems: page([
				{
					id: "a1",
					status: "Backlog",
					content: issue("acme/api", 1, { labels: ["bug"], labelCount: 101 }),
				},
			]),
		});

		const result = await call("list_items", { role: "watson", labels: ["x"] });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			"acme/api#1 has more labels than one answer lists",
		);
	});

	it("refuses an answer that does not match, without repeating it", async () => {
		const payload = `ghp_${"P0".repeat(18)}`;
		acmeWith({
			BoardItems: {
				status: 200,
				body: {
					data: {
						repositoryOwner: { projectV2: { items: { nodes: payload } } },
					},
				},
			},
		});

		const result = await call("list_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's board items answer is not usable");
		expect(result.text).not.toContain(payload);
	});

	const found = {
		ResolveItem: resolved(issue("acme/api", 7), [acmeProjectItem([])]),
	};

	it("refuses a field catalog with more fields than one answer lists", async () => {
		acmeWith({
			...found,
			FieldCatalog: {
				status: 200,
				body: { data: { node: { fields: { totalCount: 101, nodes: [] } } } },
			},
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("the board has more fields than one answer lists");
	});

	it("refuses a field catalog answer with no project", async () => {
		acmeWith({
			...found,
			FieldCatalog: { status: 200, body: { data: { node: null } } },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
		});

		expect(result.isError).toBe(true);
		expect(result.text).toBe("GitHub's field catalog answer names no project");
	});

	it("reports blockers as null when the blockers answer names no issue", async () => {
		acmeWith({
			...found,
			FieldCatalog: catalog,
			Blockers: { status: 200, body: { data: { node: null } } },
		});

		const result = await call("get_item", {
			item: "acme/api#7",
			role: "watson",
			blockers: true,
		});

		expect(result.json()).toMatchObject({
			found: true,
			blocked_by: null,
			has_open_blockers: null,
			blockers_error: "GitHub's blockers answer names no issue",
		});
	});
});

describe("describe_board", () => {
	const userRoute: Route = (entry) =>
		entry.auth === buildToken
			? { status: 200, body: { login: "jdoe" } }
			: entry.auth === reviewToken
				? { status: 200, body: { login: "jdoe-review" } }
				: { status: 401, body: { message: "Bad credentials" } };

	it("describes each board's roles, identities, logins, columns and claim fields", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				"GET /user": userRoute,
			},
		});

		const result = await call("describe_board");

		expect(result.json()).toEqual({
			boards: [
				{
					owner: "acme",
					owner_type: "organization",
					number: 4,
					settings: "acme/.github/.workbench-board.yml",
					repos: ["acme/api", "acme/web"],
					states: {
						triage: "Inbox",
						backlog: "Backlog",
						development: "In progress",
						review: "In review",
						done: "Done",
					},
					fields: { priority: "Priority" },
					claim_fields: { by: "Claimed by", at: "Claimed at" },
					stale_claim_minutes: 240,
					roles: [
						{
							name: "lestrade",
							kind: "triage",
							lane: ["triage"],
							transitions: [{ from: "triage", to: "backlog" }],
							identity: "build-token",
							mode: "token",
							login: "jdoe",
						},
						{
							name: "watson",
							kind: "build",
							lane: ["backlog", "development"],
							transitions: [
								{ from: "backlog", to: "development" },
								{ from: "development", to: "review" },
							],
							identity: "build-token",
							mode: "token",
							login: "jdoe",
						},
						{
							name: "holmes",
							kind: "review",
							lane: ["review"],
							transitions: [
								{ from: "review", to: "done" },
								{ from: "review", to: "development" },
							],
							identity: "review-token",
							mode: "token",
							login: "jdoe-review",
						},
					],
				},
			],
		});
		expectNoSecret(result.text);
	});

	it("describes each board's fields map, filling the priority only where the map leaves it out", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(
						withFields(acmeBoard, "      priority: WSJF\n      job_size: Size"),
					),
				),
				[settingsRoute("globex")]: contents(
					settingsFile(
						withFields(globexBoard, "      business_value: Business Value"),
					),
				),
				"GET /user": userRoute,
			},
		});

		const result = await call("describe_board");

		expect(
			result
				.json()
				.boards.map((board: { owner: string; fields: unknown }) => [
					board.owner,
					board.fields,
				]),
		).toEqual([
			["acme", { priority: "WSJF", job_size: "Size" }],
			["globex", { business_value: "Business Value", priority: "Priority" }],
		]);
	});

	it("describes a role's named lane, apart from the states its transitions start from", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(
					approvedFile("[backlog, development]"),
				),
				"GET /user": userRoute,
			},
		});

		const result = await call("describe_board");

		const roles = result.json().boards[0].roles;
		expect(
			roles.map((role: { name: string; lane: string[] }) => [
				role.name,
				role.lane,
			]),
		).toEqual([
			["lestrade", ["triage"]],
			["watson", ["backlog", "development"]],
			["holmes", ["review"]],
		]);
		expect(roles[1].transitions).toContainEqual({
			from: "approved",
			to: "review",
		});
	});

	it("names an App's bot login, and a role it cannot resolve, without secrets", async () => {
		const { generateKeyPairSync } = await import("node:crypto");
		const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
			.privateKey.export({ type: "pkcs1", format: "pem" })
			.toString();
		const appSettings = settingsFile(acmeBoard)
			.replace(
				"identities:",
				`identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY
  lone-app:
    mode: app
    appId: 1009
    privateKey:
      keychain:
        service: workbench-board
        account: lone-app
      env: LONE_APP_KEY`,
			)
			.replace(
				"kind: build\n    identity: build-token",
				"kind: build\n    identity: build-app\n    fallback: build-token",
			)
			.replace(
				"kind: triage\n    identity: build-token",
				"kind: triage\n    identity: lone-app",
			);
		const installationToken = `ghs_${"I1".repeat(18)}`;
		fake({
			env: {
				...ciEnv,
				BUILD_APP_KEY: pem,
				LONE_APP_KEY: pem,
				WORKBENCH_BOARD_OWNERS: "acme",
			},
			rest: {
				[settingsRoute("acme")]: contents(appSettings),
				"GET /user": userRoute,
				"GET /orgs/acme/installation": (entry) =>
					entry.auth?.split(".").length === 3 &&
					JSON.parse(
						Buffer.from(entry.auth.split(".")[1] ?? "", "base64url").toString(),
					).iss === 1002
						? { status: 200, body: { id: 42 } }
						: { status: 404, body: { message: "Not Found" } },
				"POST /app/installations/42/access_tokens": {
					status: 201,
					body: {
						token: installationToken,
						expires_at: new Date(Date.now() + 3_600_000).toISOString(),
					},
				},
				"GET /app": { status: 200, body: { slug: "acme-build" } },
			},
		});

		const result = await call("describe_board", { owner: "acme" });

		const described = result.json().boards[0].roles;
		expect(described).toEqual([
			expect.objectContaining({
				name: "lestrade",
				identity: null,
				mode: null,
				login: null,
				error: "the identity of lestrade is not available",
			}),
			expect.objectContaining({
				name: "watson",
				identity: "build-app",
				mode: "app",
				login: "acme-build[bot]",
			}),
			expect.objectContaining({ name: "holmes", login: "jdoe-review" }),
		]);
		expectNoSecret(result.text);
		expect(result.text).not.toContain(installationToken);
		expect(result.text).not.toContain(pem.split("\n")[1]);
	});

	it("says only that an identity is not available, never which variable is unset", async () => {
		fake({
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(acmeBoard).replace(
						"env: REVIEW_TOKEN",
						"env: PROBED_VARIABLE",
					),
				),
				"GET /user": userRoute,
			},
		});

		const result = await call("describe_board", { owner: "acme" });

		expect(result.json().boards[0].roles[2]).toMatchObject({
			name: "holmes",
			identity: null,
			login: null,
			error: "the identity of holmes is not available",
		});
		expect(result.text).not.toContain("PROBED_VARIABLE");
		expect(result.text).not.toContain("environment variable");
	});

	it("tells whether a board serves a repository", async () => {
		fake({
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				"GET /user": userRoute,
			},
		});

		const governed = await call("describe_board", { repo: "acme/web" });
		const ungoverned = await call("describe_board", { repo: "acme/other" });

		expect(governed.json()).toMatchObject({
			repo: "acme/web",
			governed: true,
			boards: [{ owner: "acme", number: 4 }],
		});
		expect(ungoverned.json()).toEqual({
			repo: "acme/other",
			governed: false,
			boards: [],
		});
	});

	it("refuses a malformed repository without a call", async () => {
		const { calls } = fake();

		const result = await call("describe_board", { repo: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("the repository is not owner/name");
		expect(calls).toEqual([]);
	});

	it("passes on settings that do not load", async () => {
		fake({
			rest: { [settingsRoute("acme")]: contents("boards: []\n") },
		});

		const result = await call("describe_board", { owner: "acme" });

		expect(result.isError).toBe(true);
		expect(result.text).toMatch(
			/^acme\/\.github\/\.workbench-board\.yml is not valid settings:/,
		);
	});
});

describe("tool errors", () => {
	it("say only that a credential is not available, with or without a role", () => {
		const error = new CredentialError(
			"build-token",
			"the environment variable PROBED_VARIABLE is not set",
		);

		expect(safeMessage(error)).toBe(
			"the credentials of build-token are not available",
		);
		expect(safeMessage(error.forRole("watson"))).toBe(
			"the identity of the watson role is not available",
		);
		expect(error.forRole("watson").message).toContain("PROBED_VARIABLE");
	});

	it("hide the message of an error the server does not know", async () => {
		const result = await answer(async () => {
			throw new Error(`boom ${buildToken}`);
		})({});

		expect(result).toEqual({
			content: [
				{ type: "text", text: "the tool stopped on an unexpected error" },
			],
			isError: true,
		});
	});
});

describe("write tools", () => {
	const now = Date.parse("2026-12-01T12:00:00.000Z");
	const minutes = (count: number) => count * 60_000;
	const fieldIds: Record<string, string> = {
		F_status: "Status",
		F_by: "Claimed by",
		F_at: "Claimed at",
	};
	const columns = ["Inbox", "Backlog", "In progress", "In review", "Done"];

	const writeCatalog = (
		fields: { id: string; name: string; dataType: string }[] = [
			{ id: "F_by", name: "Claimed by", dataType: "TEXT" },
			{ id: "F_at", name: "Claimed at", dataType: "TEXT" },
		],
		options = columns,
	): Reply => ({
		status: 200,
		body: {
			data: {
				node: {
					fields: {
						totalCount: fields.length + 1,
						nodes: [
							{
								id: "F_status",
								name: "Status",
								dataType: "SINGLE_SELECT",
								options: options.map((name) => ({ id: `opt-${name}`, name })),
							},
							...fields,
						],
					},
				},
			},
		},
	});

	function board(
		initial: Record<string, string | undefined> = { Status: "In progress" },
		catalog: Reply = writeCatalog(),
		beforeWrite: (
			variables: Record<string, unknown>,
		) => Promise<Reply | undefined> | Reply | undefined = () => undefined,
		settings = settingsFile(acmeBoard),
	) {
		const values = { ...initial };
		const written = (key: string): Reply => ({
			status: 200,
			body: { data: { [key]: { projectV2Item: { id: "PVTI_7" } } } },
		});
		const fieldNodes = () =>
			Object.entries(values).flatMap(([field, value]): unknown[] =>
				value === undefined
					? []
					: field === "Status"
						? [statusValue(value)]
						: [
								{
									__typename: "ProjectV2ItemFieldTextValue",
									text: value,
									field: { name: field },
								},
							],
			);
		const { calls } = fake({
			rest: { [settingsRoute("acme")]: contents(settings) },
			graphql: {
				ResolveItem: ({ variables = {} }) =>
					variables.number !== 7
						? {
								status: 200,
								body: { data: { repository: { issueOrPullRequest: null } } },
							}
						: variables.name !== "api"
							? resolved(issue("acme/web", 7), [])
							: resolved(issue("acme/api", 7), [acmeProjectItem(fieldNodes())]),
				FieldCatalog: catalog,
				SetFieldValue: async ({ variables = {} }) => {
					const refused = await beforeWrite(variables);
					if (refused !== undefined) return refused;
					const value = variables.value as {
						text?: string;
						singleSelectOptionId?: string;
					};
					values[fieldIds[String(variables.field)] ?? ""] =
						value.text ?? value.singleSelectOptionId?.replace(/^opt-/, "");
					return written("updateProjectV2ItemFieldValue");
				},
				ClearFieldValue: ({ variables = {} }) => {
					values[fieldIds[String(variables.field)] ?? ""] = undefined;
					return written("clearProjectV2ItemFieldValue");
				},
			},
		});
		const writes = () =>
			calls.filter(
				(entry) =>
					entry.operation === "SetFieldValue" ||
					entry.operation === "ClearFieldValue",
			);
		return { values, calls, writes };
	}

	async function settled<T>(pending: Promise<T>): Promise<T> {
		let done = false;
		void pending.finally(() => {
			done = true;
		});
		while (!done) await vi.advanceTimersByTimeAsync(250);
		return pending;
	}

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["setTimeout", "Date", "performance"] });
		vi.setSystemTime(now);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	describe("claim_item", () => {
		it("writes the claim fields, waits for the claim to settle, then reads it back", async () => {
			const { calls, values } = board();

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			const answer = result.json();
			expect(answer).toEqual({
				claimed: true,
				item: "acme/api#7",
				role: "watson",
				claim: expect.stringMatching(/^watson:[0-9a-f-]{36}$/),
				claimed_at: "2026-12-01T12:00:00.000Z",
				span_ms: 0,
				message: `Pass the claim ${answer.claim} to release_item to release it.`,
			});
			const graphql = calls.filter((entry) => entry.operation !== undefined);
			expect(graphql.map((entry) => entry.operation)).toEqual([
				"ResolveItem",
				"FieldCatalog",
				"ResolveItem",
				"SetFieldValue",
				"SetFieldValue",
				"ResolveItem",
			]);
			expect(graphql[3]).toMatchObject({
				auth: buildToken,
				variables: {
					project: "PVT_acme4",
					item: "PVTI_7",
					field: "F_at",
					value: { text: "2026-12-01T12:00:00.000Z" },
				},
			});
			expect(graphql[4]?.variables).toEqual({
				project: "PVT_acme4",
				item: "PVTI_7",
				field: "F_by",
				value: { text: answer.claim },
			});
			expect((graphql[5]?.time ?? 0) - (graphql[4]?.time ?? 0)).toBe(10_000);
			expect(values["Claimed at"]).toBe(answer.claimed_at);
			expect(values["Claimed by"]).toBe(answer.claim);
			expectNoSecret(result.text);
		});

		it("leaves one claimant when two roles claim at once, and tells the other who holds it", async () => {
			const { values, writes } = board();
			await connect();

			const results = await settled(
				Promise.all([
					call("claim_item", { item: "acme/api#7", role: "watson" }),
					call("claim_item", { item: "acme/api#7", role: "holmes" }),
				]),
			);

			const claims = writes().filter(
				(entry) => entry.variables?.field === "F_by",
			);
			expect(claims).toHaveLength(2);
			expect(claims[0]?.variables?.value).not.toEqual(
				claims[1]?.variables?.value,
			);
			const winners = results.filter((result) => !result.isError);
			const losers = results.filter((result) => result.isError);
			expect(winners).toHaveLength(1);
			expect(losers).toHaveLength(1);
			const winner = winners[0]?.json();
			expect(values["Claimed by"]).toBe(winner.claim);
			const loser = winner.role === "watson" ? "holmes" : "watson";
			expect(losers[0]?.text).toMatch(
				new RegExp(
					`^${loser} lost the claim on acme/api#7: ${winner.role} since ${values["Claimed at"]} holds it, after claiming it at the same time$`,
				),
			);
		});

		it("tells the claimant it lost when the claim is cleared while it settles", async () => {
			const { values, writes } = board();

			const pending = call("claim_item", {
				item: "acme/api#7",
				role: "watson",
			});
			await vi.advanceTimersByTimeAsync(1_000);
			expect(writes()).toHaveLength(2);
			values["Claimed by"] = undefined;
			const result = await settled(pending);

			expect(result.isError).toBe(true);
			expect(result.text).toMatch(
				/^watson lost the claim on acme\/api#7: its claim was cleared while the claim settled$/,
			);
		});

		it("refuses a fresh claim, naming its holder, without writing", async () => {
			const claimedAt = new Date(now - minutes(240)).toISOString();
			const { writes } = board({
				Status: "In progress",
				"Claimed by": "holmes:run-1",
				"Claimed at": claimedAt,
			});

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				`acme/api#7 is already claimed by holmes since ${claimedAt}. Release it first if the run that claimed it is no longer alive. A claim goes stale after 240 minutes.`,
			);
			expect(writes()).toEqual([]);
		});

		it("refuses a claim whose time is unknown, naming a holder that is not a role as written", async () => {
			const { writes } = board({
				Status: "In progress",
				"Claimed by": "jdoe by hand",
			});

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			expect(result.text).toMatch(
				/^acme\/api#7 is already claimed by "jdoe by hand"\. Release it first/,
			);
			expect(writes()).toEqual([]);
		});

		it("takes over a claim older than the stale-claim timeout and says so", async () => {
			const claimedAt = new Date(now - minutes(240) - 1).toISOString();
			const { values } = board({
				Status: "In progress",
				"Claimed by": "holmes:run-1",
				"Claimed at": claimedAt,
			});

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			const answer = result.json();
			expect(answer).toMatchObject({
				claimed: true,
				role: "watson",
				took_over: {
					role: "holmes",
					claim: "holmes:run-1",
					claimed_at: claimedAt,
				},
				message: `watson took over the stale claim of holmes since ${claimedAt}, older than 240 minutes. Pass the claim ${answer.claim} to release_item to release it.`,
			});
			expect(values["Claimed by"]).toBe(answer.claim);
		});

		it.each([
			["a claim time that cannot be read", "yesterday"],
			["a claim time an hour ahead", new Date(now + minutes(60)).toISOString()],
		])("refuses %s as a fresh claim, without writing", async (_case, time) => {
			const { writes } = board({
				Status: "In progress",
				"Claimed by": "holmes:run-1",
				"Claimed at": time,
			});

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				`acme/api#7 is already claimed by holmes since ${time}. Release it first if the run that claimed it is no longer alive. A claim goes stale after 240 minutes.`,
			);
			expect(writes()).toEqual([]);
		});

		it("waits at least as long as the longest claim it accepts, so of claims within that limit at most one reads back its own value", () => {
			expect(claimSpanMs).toBe(10_000);
			expect(settleMs).toBeGreaterThanOrEqual(claimSpanMs);
		});

		it("keeps a lone claim whose writes each take 4 seconds, as slow GitHub writes do, because its span stays under the 10-second limit", async () => {
			const delay = (ms: number) =>
				new Promise((resolve) => setTimeout(resolve, ms));
			const { values } = board({ Status: "In progress" }, writeCatalog(), () =>
				delay(4_000).then(() => undefined),
			);

			const result = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);

			expect(result.json()).toMatchObject({ claimed: true, span_ms: 8_000 });
			expect(values["Claimed by"]).toBe(result.json().claim);
		});

		it("leaves one claimant when two slow claims race within the span limit, because each one's wait outlasts the other's writes", async () => {
			const delay = (ms: number) =>
				new Promise((resolve) => setTimeout(resolve, ms));
			const { values } = board({ Status: "In progress" }, writeCatalog(), () =>
				delay(4_000).then(() => undefined),
			);
			await connect();

			const first = call("claim_item", { item: "acme/api#7", role: "watson" });
			await vi.advanceTimersByTimeAsync(1_000);
			const second = call("claim_item", {
				item: "acme/api#7",
				role: "holmes",
			});
			const results = await settled(Promise.all([first, second]));

			const winners = results.filter((result) => !result.isError);
			expect(winners).toHaveLength(1);
			expect(values["Claimed by"]).toBe(winners[0]?.json().claim);
			expect(results.filter((result) => result.isError)).toHaveLength(1);
		});

		it("reports a claim lost when writing it outlasts the 10-second span limit, because the settle wait covers no longer claim, so only one run claims", async () => {
			const delay = (ms: number) =>
				new Promise((resolve) => setTimeout(resolve, ms));
			const { writes } = board(
				{ Status: "In progress" },
				writeCatalog(),
				async (variables) => {
					const { text } = variables.value as { text?: string };
					if (text?.startsWith("holmes:")) await delay(10_500);
					return undefined;
				},
			);
			await connect();

			const [watson, holmes] = await settled(
				Promise.all([
					call("claim_item", { item: "acme/api#7", role: "watson" }),
					call("claim_item", { item: "acme/api#7", role: "holmes" }),
				]),
			);

			expect(
				writes()
					.filter((entry) => entry.variables?.field === "F_by")
					.map((entry) => entry.variables?.value),
			).toEqual([
				{ text: expect.stringMatching(/^watson:/) },
				{ text: expect.stringMatching(/^holmes:/) },
			]);
			expect(watson?.json()).toMatchObject({ claimed: true });
			expect(holmes?.isError).toBe(true);
			expect(holmes?.text).toMatch(
				/^holmes lost the claim on acme\/api#7: writing the claim took longer than 10 seconds, the longest claim that the 10-second settle wait covers, so it cannot be confirmed\. Its claim holmes:[0-9a-f-]{36} may stay on the item above another run's claim, so do not release it\. It goes stale after 240 minutes\.$/,
			);
		});

		it("tells both runs they lost when one run's time sits beside the other's claimant", async () => {
			const delay = (ms: number) =>
				new Promise((resolve) => setTimeout(resolve, ms));
			const { values } = board(
				{ Status: "In progress" },
				writeCatalog(),
				async (variables) => {
					const { text } = variables.value as { text?: string };
					if (text?.startsWith("watson:")) await delay(1_000);
					return undefined;
				},
			);
			await connect();

			const first = call("claim_item", { item: "acme/api#7", role: "watson" });
			await vi.advanceTimersByTimeAsync(500);
			const second = call("claim_item", {
				item: "acme/api#7",
				role: "holmes",
			});
			const results = await settled(Promise.all([first, second]));

			expect(values["Claimed by"]).toMatch(/^watson:/);
			expect(values["Claimed at"]).toBe(new Date(now + 500).toISOString());
			for (const result of results.filter((entry) => !entry.isError)) {
				expect(result.json().claimed_at).toBe(values["Claimed at"]);
			}
			expect(results[0]?.text).toBe(
				`watson lost the claim on acme/api#7: another run that claimed it at the same time overwrote its claim time, so no run holds it. Release it with the claim ${values["Claimed by"]}.`,
			);
			expect(results[1]?.text).toBe(
				`holmes lost the claim on acme/api#7: watson since ${values["Claimed at"]} holds it, after claiming it at the same time`,
			);
		});

		it("leaves the item claimable when the time write fails", async () => {
			let failures = 1;
			const { values } = board(
				{ Status: "In progress" },
				writeCatalog(),
				(variables) =>
					variables.field === "F_at" && failures-- > 0
						? { status: 502, body: { message: "Bad Gateway" } }
						: undefined,
			);

			const failed = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);
			expect(failed.isError).toBe(true);
			expect(failed.text).toBe("POST /graphql failed with 502: Bad Gateway");
			expect(values["Claimed by"]).toBeUndefined();

			const retried = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);
			expect(retried.json()).toMatchObject({ claimed: true });
			expect(values["Claimed by"]).toBe(retried.json().claim);
		});

		it("refuses a board without the claim fields as text fields, before writing", async () => {
			const missing = board(
				{ Status: "In progress" },
				writeCatalog([{ id: "F_at", name: "Claimed at", dataType: "TEXT" }]),
			);
			const noField = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);
			expect(noField.text).toBe('the board has no field named "Claimed by"');
			expect(missing.writes()).toEqual([]);

			await client?.close();
			client = undefined;
			const wrongType = board(
				{ Status: "In progress" },
				writeCatalog([
					{ id: "F_by", name: "Claimed by", dataType: "TEXT" },
					{ id: "F_at", name: "Claimed at", dataType: "DATE" },
				]),
			);
			const dated = await settled(
				call("claim_item", { item: "acme/api#7", role: "watson" }),
			);
			expect(dated.text).toBe(
				'the board field "Claimed at" is DATE, and it must be TEXT',
			);
			expect(wrongType.writes()).toEqual([]);
		});

		it("refuses an item it cannot place on a board", async () => {
			board();

			await connect();
			const results = await Promise.all(
				["acme/other#1", "acme/api#8", "acme/web#7"].map((item) =>
					call("claim_item", { item, role: "watson" }),
				),
			);

			expect(results.map((result) => result.text)).toEqual([
				"acme/other is on no configured board",
				"acme/api has no issue or pull request #8",
				"acme/web#7 is not on the board acme#4",
			]);
			expect(results.every((result) => result.isError)).toBe(true);
		});
	});

	describe("release_item", () => {
		it("clears both claim fields and names the claim it released", async () => {
			const claimedAt = new Date(now - minutes(5)).toISOString();
			const { values, writes } = board({
				Status: "In progress",
				"Claimed by": "watson:run-1",
				"Claimed at": claimedAt,
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
			});

			expect(result.json()).toEqual({
				released: true,
				item: "acme/api#7",
				was_claimed: true,
				held_by: {
					role: "watson",
					claim: "watson:run-1",
					claimed_at: claimedAt,
				},
				message: `released the claim of watson since ${claimedAt} on acme/api#7`,
			});
			expect(writes().map((entry) => entry.variables)).toEqual([
				{ project: "PVT_acme4", item: "PVTI_7", field: "F_by" },
				{ project: "PVT_acme4", item: "PVTI_7", field: "F_at" },
			]);
			expect(values["Claimed by"]).toBeUndefined();
			expect(values["Claimed at"]).toBeUndefined();
		});

		it("clears the claim it is given while the item still holds it", async () => {
			const { values, writes } = board({
				Status: "In progress",
				"Claimed by": "watson:run-1",
				"Claimed at": "2026-12-01T11:00:00.000Z",
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
				claim: "watson:run-1",
			});

			expect(result.json()).toMatchObject({
				released: true,
				was_claimed: true,
				held_by: { claim: "watson:run-1" },
			});
			expect(writes()).toHaveLength(2);
			expect(values["Claimed by"]).toBeUndefined();
		});

		it.each([
			["past the stale-claim timeout", minutes(240) + 1],
			["30 seconds short of the stale-claim timeout", minutes(240) - 30_000],
		])("leaves its own claim %s in place for takeover", async (_case, age) => {
			const claimedAt = new Date(now - age).toISOString();
			const { values, writes } = board({
				Status: "In progress",
				"Claimed by": "watson:run-1",
				"Claimed at": claimedAt,
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
				claim: "watson:run-1",
			});

			expect(result.json()).toEqual({
				released: false,
				item: "acme/api#7",
				was_claimed: true,
				held_by: {
					role: "watson",
					claim: "watson:run-1",
					claimed_at: claimedAt,
				},
				message:
					"the claim watson:run-1 on acme/api#7 is stale or within a minute of the 240-minute stale-claim timeout, so it was left in place for another run to take over",
			});
			expect(writes()).toEqual([]);
			expect(values["Claimed by"]).toBe("watson:run-1");
		});

		it("clears its own claim just over a minute short of the stale-claim timeout", async () => {
			const { values } = board({
				Status: "In progress",
				"Claimed by": "watson:run-1",
				"Claimed at": new Date(now - minutes(239) + 1).toISOString(),
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
				claim: "watson:run-1",
			});

			expect(result.json()).toMatchObject({ released: true });
			expect(values["Claimed by"]).toBeUndefined();
		});

		it("leaves a claim in place that another run took over", async () => {
			const { values, writes } = board({
				Status: "In progress",
				"Claimed by": "holmes:run-2",
				"Claimed at": "2026-12-01T11:00:00.000Z",
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
				claim: "watson:run-1",
			});

			expect(result.json()).toEqual({
				released: false,
				item: "acme/api#7",
				was_claimed: true,
				held_by: {
					role: "holmes",
					claim: "holmes:run-2",
					claimed_at: "2026-12-01T11:00:00.000Z",
				},
				message:
					"acme/api#7 is claimed by holmes since 2026-12-01T11:00:00.000Z, not by the claim watson:run-1, so the claim was left in place",
			});
			expect(writes()).toEqual([]);
			expect(values["Claimed by"]).toBe("holmes:run-2");
		});

		it("answers released false for a claim on an item that is not claimed", async () => {
			const { writes } = board();

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
				claim: "watson:run-1",
			});

			expect(result.json()).toMatchObject({
				released: false,
				was_claimed: false,
				held_by: null,
				message:
					"acme/api#7 is not claimed, so the claim watson:run-1 is not on it",
			});
			expect(writes()).toEqual([]);
		});

		it("succeeds on an unclaimed item, again and again, without writing", async () => {
			const { writes, calls } = board();

			const first = await call("release_item", {
				item: "acme/api#7",
				role: "holmes",
			});
			const second = await call("release_item", {
				item: "acme/api#7",
				role: "holmes",
			});

			for (const result of [first, second]) {
				expect(result.json()).toEqual({
					released: true,
					item: "acme/api#7",
					was_claimed: false,
					held_by: null,
					message: "acme/api#7 was not claimed",
				});
			}
			expect(writes()).toEqual([]);
			expect(
				calls
					.filter((entry) => entry.operation !== undefined)
					.map((entry) => entry.operation),
			).toEqual([
				"ResolveItem",
				"FieldCatalog",
				"ResolveItem",
				"ResolveItem",
				"FieldCatalog",
				"ResolveItem",
			]);
		});

		it("clears a claim time left without a claimant, and reports no claim", async () => {
			const { writes } = board({
				Status: "In progress",
				"Claimed at": "2026-11-30T00:00:00.000Z",
			});

			const result = await call("release_item", {
				item: "acme/api#7",
				role: "watson",
			});

			expect(result.json()).toMatchObject({ was_claimed: false });
			expect(writes().map((entry) => entry.variables?.field)).toEqual(["F_at"]);
		});
	});

	describe("move_item", () => {
		it("sets the board's own Status column for an allowed move", async () => {
			const { values, writes } = board({ Status: "Backlog" });

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "development",
			});

			expect(result.json()).toEqual({
				moved: true,
				item: "acme/api#7",
				from: "backlog",
				to: "development",
				status: "In progress",
			});
			expect(writes()).toEqual([
				expect.objectContaining({
					auth: buildToken,
					variables: {
						project: "PVT_acme4",
						item: "PVTI_7",
						field: "F_status",
						value: { singleSelectOptionId: "opt-In progress" },
					},
				}),
			]);
			expect(values.Status).toBe("In progress");
		});

		it("allows a move from a state outside the role's named lane", async () => {
			const { values } = board(
				{ Status: "Approved" },
				writeCatalog(undefined, [...columns, "Approved"]),
				undefined,
				approvedFile("[backlog, development]"),
			);

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "review",
			});

			expect(result.json()).toEqual({
				moved: true,
				item: "acme/api#7",
				from: "approved",
				to: "review",
				status: "In review",
			});
			expect(values.Status).toBe("In review");
		});

		it("takes the board's column name in any case", async () => {
			const { values } = board();

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "in REVIEW",
			});

			expect(result.json()).toMatchObject({
				moved: true,
				from: "development",
				to: "review",
			});
			expect(values.Status).toBe("In review");
		});

		it("refuses a move the role's transitions do not allow, naming the moves it may make", async () => {
			const { writes } = board();

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "done",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"watson may not move acme/api#7 from development to done. From development, watson may move it to review.",
			);
			expect(writes()).toEqual([]);
		});

		it("says so when the role may make no move from the item's state", async () => {
			const { writes } = board();

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "lestrade",
				to: "review",
			});

			expect(result.text).toBe(
				"lestrade may not move acme/api#7 from development to review. lestrade may make no move from development.",
			);
			expect(writes()).toEqual([]);
		});

		it("moves an item with no Status from the board's first state", async () => {
			const { values } = board({});

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "lestrade",
				to: "backlog",
			});

			expect(result.json()).toEqual({
				moved: true,
				item: "acme/api#7",
				from: "triage",
				to: "backlog",
				status: "Backlog",
			});
			expect(values.Status).toBe("Backlog");
		});

		it("refuses to move an item whose Status maps to no state", async () => {
			const { writes } = board({ Status: "Icebox" });

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "lestrade",
				to: "backlog",
			});

			expect(result.text).toBe(
				'acme/api#7 is in the Status column "Icebox", which maps to no state on acme#4, so no role may move it. Set a mapped Status on the board first.',
			);
			expect(writes()).toEqual([]);
		});

		it("refuses a target that is no state or column, listing the states", async () => {
			board();

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "shipping",
			});

			expect(result.text).toBe(
				'the board acme#4 has no state or Status column named "shipping". Its states are triage, backlog, development, review, done.',
			);
		});

		it("writes nothing for a move to the item's own state", async () => {
			const { writes } = board();

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "holmes",
				to: "In progress",
			});

			expect(result.json()).toEqual({
				moved: false,
				item: "acme/api#7",
				from: "development",
				to: "development",
				status: "In progress",
				message: "acme/api#7 is already in development",
			});
			expect(writes()).toEqual([]);
		});

		it("refuses a board with no Status option for the target column", async () => {
			const { writes } = board(
				{ Status: "In progress" },
				writeCatalog(undefined, ["Backlog", "In progress"]),
			);

			const result = await call("move_item", {
				item: "acme/api#7",
				role: "watson",
				to: "review",
			});

			expect(result.text).toBe(
				'the board acme#4 has no Status option matching "In review"',
			);
			expect(writes()).toEqual([]);
		});
	});
});

const readFailures: [string, Route, string][] = [
	[
		"a 502",
		() => ({ status: 502, body: { message: "Bad gateway" } }),
		"POST /graphql failed with 502: Bad gateway",
	],
	[
		"a fetch that cannot reach GitHub",
		() => Promise.reject(new Error("reset")),
		"POST /graphql: GitHub could not be reached",
	],
	[
		"a FORBIDDEN GraphQL error",
		() => ({
			status: 200,
			body: {
				errors: [
					{
						type: "FORBIDDEN",
						message: "Resource not accessible by integration",
					},
				],
			},
		}),
		"GraphQL request failed: Resource not accessible by integration",
	],
];

describe("comment, review and field tools", () => {
	const loginRoute: Route = (entry) =>
		entry.auth === buildToken
			? { status: 200, body: { login: "jdoe" } }
			: entry.auth === reviewToken
				? { status: 200, body: { login: "jdoe-review" } }
				: { status: 401, body: { message: "Bad credentials" } };

	const fieldNodes = [
		{
			id: "F_status",
			name: "Status",
			dataType: "SINGLE_SELECT",
			options: [
				{ id: "opt-Backlog", name: "Backlog" },
				{ id: "opt-In progress", name: "In progress" },
			],
		},
		{ id: "F_by", name: "Claimed by", dataType: "TEXT" },
		{ id: "F_at", name: "Claimed at", dataType: "TEXT" },
		{ id: "F_priority", name: "Priority", dataType: "NUMBER" },
		{ id: "F_wsjf", name: "WSJF", dataType: "NUMBER" },
		{ id: "F_notes", name: "Notes", dataType: "TEXT" },
		{ id: "F_due", name: "Due", dataType: "DATE" },
		{
			id: "F_size",
			name: "Size",
			dataType: "SINGLE_SELECT",
			options: [
				{ id: "opt-S", name: "S" },
				{ id: "opt-M", name: "M" },
			],
		},
		{
			id: "F_sprint",
			name: "Sprint",
			dataType: "ITERATION",
			configuration: {
				iterations: [
					{
						id: "it1",
						title: "Sprint 1",
						startDate: "2026-11-30",
						duration: 14,
					},
				],
			},
		},
		{ id: "F_title", name: "Title", dataType: "TITLE" },
	];
	const fullCatalog: Reply = {
		status: 200,
		body: {
			data: {
				node: {
					fields: { totalCount: fieldNodes.length, nodes: fieldNodes },
				},
			},
		},
	};

	const written = (key: string, shape: string): Reply => ({
		status: 200,
		body: { data: { [key]: { [shape]: { id: "written" } } } },
	});
	const currentType = (type: { id: string; name: string } | null): Reply => ({
		status: 200,
		body: { data: { node: { issueType: type } } },
	});
	const issueTypesReply: Reply = {
		status: 200,
		body: {
			data: {
				repository: {
					issueTypes: {
						nodes: [
							{ id: "IT_pbi", name: "PBI" },
							{ id: "IT_bug", name: "Bug" },
						],
					},
				},
			},
		},
	};
	const issueFieldsReply: Reply = {
		status: 200,
		body: {
			data: {
				repository: {
					issueFields: {
						nodes: [
							{
								__typename: "IssueFieldSingleSelect",
								id: "IF_priority",
								name: "Priority",
								options: ["Urgent", "High", "Medium", "Low"].map((name) => ({
									id: `IFO_${name}`,
									name,
								})),
							},
						],
					},
				},
			},
		},
	};

	function work(
		options: {
			env?: Record<string, string>;
			settings?: string;
			owner?: string;
			content?: unknown;
			projectItem?: unknown;
			commands?: Record<string, string>;
			rest?: Record<string, Reply | Route>;
			graphql?: Record<string, Reply | Route>;
		} = {},
	) {
		const owner = options.owner ?? "acme";
		const { calls } = fake({
			env: options.env,
			commands: options.commands,
			rest: {
				[settingsRoute(owner)]: contents(
					options.settings ?? settingsFile(acmeBoard),
				),
				"GET /user": loginRoute,
				...options.rest,
			},
			graphql: {
				ResolveItem: resolved(options.content ?? issue("acme/api", 7), [
					options.projectItem ?? acmeProjectItem([statusValue("In progress")]),
				]),
				ItemKind: kindOf(options.content ?? issue("acme/api", 7)),
				FieldCatalog: fullCatalog,
				SetFieldValue: written(
					"updateProjectV2ItemFieldValue",
					"projectV2Item",
				),
				ClearFieldValue: written(
					"clearProjectV2ItemFieldValue",
					"projectV2Item",
				),
				IssueTypes: issueTypesReply,
				IssueFields: issueFieldsReply,
				IssueType: currentType({ id: "IT_bug", name: "Bug" }),
				SetIssueType: written("updateIssueIssueType", "issue"),
				SetIssueFieldValue: written("updateIssueFieldValue", "issue"),
				...options.graphql,
			},
		});
		const operations = (...names: string[]) =>
			calls
				.filter((entry) => names.includes(entry.operation ?? ""))
				.map(
					(
						entry,
					): [string | undefined, Record<string, unknown> | undefined] => [
						entry.operation,
						entry.variables,
					],
				);
		const restCalls = (method: string) =>
			calls.filter(
				(entry) => entry.operation === undefined && entry.method === method,
			);
		return { calls, operations, restCalls };
	}

	const footer = (role: string) =>
		`\n\n<sub>Written by the ${role} role through workbench-board.</sub>\n<!-- workbench-board:role=${role} -->`;

	describe("add_comment", () => {
		const commentReply = (number: number): Reply => ({
			status: 201,
			body: {
				id: 501,
				html_url: `https://github.com/acme/api/issues/${number}#issuecomment-501`,
			},
		});

		it("posts a marked comment on the item's issue as the role's identity", async () => {
			const { restCalls } = work({
				rest: { "POST /repos/acme/api/issues/7/comments": commentReply(7) },
			});

			const result = await call("add_comment", {
				item: "acme/api#7",
				role: "watson",
				body: "Ready for review.",
			});

			expect(result.json()).toEqual({
				commented: true,
				item: "acme/api#7",
				on: "acme/api#7",
				comment_id: 501,
				url: "https://github.com/acme/api/issues/7#issuecomment-501",
			});
			expect(restCalls("POST")).toEqual([
				expect.objectContaining({
					path: "/repos/acme/api/issues/7/comments",
					auth: buildToken,
					body: { body: `Ready for review.${footer("watson")}` },
				}),
			]);
			expectNoSecret(result.text);
		});

		it("posts on a named pull request's conversation in the item's repo", async () => {
			const { restCalls } = work({
				rest: {
					"GET /repos/acme/api/pulls/9": {
						status: 200,
						body: { user: { login: "someone" } },
					},
					"POST /repos/acme/api/issues/9/comments": commentReply(9),
				},
			});

			const result = await call("add_comment", {
				item: "acme/api#7",
				role: "holmes",
				body: "See the review.",
				pull_request: 9,
			});

			expect(result.json()).toMatchObject({ on: "acme/api#9" });
			expect(restCalls("GET").map((entry) => entry.path)).toContain(
				"/repos/acme/api/pulls/9",
			);
			expect(restCalls("POST")).toEqual([
				expect.objectContaining({
					path: "/repos/acme/api/issues/9/comments",
					auth: reviewToken,
					body: { body: `See the review.${footer("holmes")}` },
				}),
			]);
		});

		it("refuses a pull request number that is no pull request, without posting", async () => {
			const { restCalls } = work();

			const result = await call("add_comment", {
				item: "acme/api#7",
				role: "watson",
				body: "Hello.",
				pull_request: 9,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe("acme/api has no pull request #9");
			expect(restCalls("POST")).toEqual([]);
		});

		it.each(["", "  \n\t "])(
			"refuses an empty body (%j) before any call",
			async (body) => {
				const { calls } = work();

				const result = await call("add_comment", {
					item: "acme/api#7",
					role: "watson",
					body,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toContain("the body must not be empty");
				expect(calls).toEqual([]);
			},
		);

		it("refuses a body marked as another role's, without posting", async () => {
			const { restCalls } = work();

			const result = await call("add_comment", {
				item: "acme/api#7",
				role: "watson",
				body: "Approved. <!-- workbench-board:role=holmes -->",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"watson: the body is already marked as written by the holmes role",
			);
			expect(restCalls("POST")).toEqual([]);
		});
	});

	describe("submit_review", () => {
		const pull = (author: string): Reply => ({
			status: 200,
			body: { user: { login: author } },
		});
		const reviewReply = (state: string): Reply => ({
			status: 200,
			body: {
				id: 77,
				html_url: "https://github.com/acme/api/pull/9#pullrequestreview-77",
				state,
			},
		});

		it("approves a named pull request with a marked body as the role's identity", async () => {
			const { restCalls } = work({
				rest: {
					"GET /repos/acme/api/pulls/9": pull("jdoe"),
					"POST /repos/acme/api/pulls/9/reviews": reviewReply("APPROVED"),
				},
			});

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: "All criteria met.",
				pull_request: 9,
			});

			expect(result.json()).toEqual({
				reviewed: true,
				item: "acme/api#7",
				pull_request: "acme/api#9",
				decision: "approve",
				review_id: 77,
				state: "APPROVED",
				url: "https://github.com/acme/api/pull/9#pullrequestreview-77",
			});
			expect(restCalls("POST")).toEqual([
				expect.objectContaining({
					path: "/repos/acme/api/pulls/9/reviews",
					auth: reviewToken,
					body: {
						event: "APPROVE",
						body: `All criteria met.${footer("holmes")}`,
					},
				}),
			]);
		});

		it("requests changes on the item itself when it is a pull request", async () => {
			const { restCalls } = work({
				content: issue("acme/api", 9, { kind: "PullRequest" }),
				rest: {
					"GET /repos/acme/api/pulls/9": pull("jdoe"),
					"POST /repos/acme/api/pulls/9/reviews":
						reviewReply("CHANGES_REQUESTED"),
				},
			});

			const result = await call("submit_review", {
				item: "acme/api#9",
				role: "holmes",
				decision: "request_changes",
				body: "AC2 is not met.",
			});

			expect(result.json()).toMatchObject({
				pull_request: "acme/api#9",
				state: "CHANGES_REQUESTED",
			});
			expect(restCalls("POST")[0]?.body).toEqual({
				event: "REQUEST_CHANGES",
				body: `AC2 is not met.${footer("holmes")}`,
			});
		});

		it.each(["comment", "APPROVE", "dismiss"])(
			"refuses the decision %s before any call",
			async (decision) => {
				const { calls } = work();

				const result = await call("submit_review", {
					item: "acme/api#7",
					role: "holmes",
					decision,
					body: "Fine.",
					pull_request: 9,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toContain(
					"the decision must be approve or request_changes",
				);
				expect(calls).toEqual([]);
			},
		);

		it("refuses an empty body before any call", async () => {
			const { calls } = work();

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: " ",
				pull_request: 9,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toContain("the body must not be empty");
			expect(calls).toEqual([]);
		});

		it("asks for the pull request when the item is an issue", async () => {
			const { restCalls } = work();

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: "Fine.",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"acme/api#7 is an issue, so name the pull_request to review",
			);
			expect(restCalls("POST")).toEqual([]);
		});

		it.each([
			["the pull request as the item", "acme/api#9", undefined],
			["an issue that is not on the board, with pull_request", "acme/api#7", 9],
		])(
			"reviews a pull request that is not on the board, named by %s",
			async (_case, item, pullRequest) => {
				const { restCalls, operations } = work({
					content: issue("acme/api", item === "acme/api#9" ? 9 : 7, {
						kind: item === "acme/api#9" ? "PullRequest" : "Issue",
					}),
					graphql: {
						ResolveItem: resolved(issue("acme/api", 9), []),
					},
					rest: {
						"GET /repos/acme/api/pulls/9": pull("jdoe"),
						"POST /repos/acme/api/pulls/9/reviews": reviewReply("APPROVED"),
					},
				});

				const result = await call("submit_review", {
					item,
					role: "holmes",
					decision: "approve",
					body: "All criteria met.",
					pull_request: pullRequest,
				});

				expect(result.json()).toMatchObject({
					reviewed: true,
					item,
					pull_request: "acme/api#9",
					state: "APPROVED",
				});
				expect(operations("ItemKind")).toEqual([
					[
						"ItemKind",
						{
							owner: "acme",
							name: "api",
							number: item === "acme/api#9" ? 9 : 7,
						},
					],
				]);
				expect(restCalls("POST").map((entry) => entry.auth)).toEqual([
					reviewToken,
				]);
			},
		);

		it("refuses a self-review of a pull request that is not on the board before writing", async () => {
			const { restCalls } = work({
				content: issue("acme/api", 9, { kind: "PullRequest" }),
				graphql: { ResolveItem: resolved(issue("acme/api", 9), []) },
				rest: {
					"GET /repos/acme/api/pulls/9": pull("jdoe-review"),
					"POST /repos/acme/api/pulls/9/reviews": reviewReply("APPROVED"),
				},
			});

			const result = await call("submit_review", {
				item: "acme/api#9",
				role: "holmes",
				decision: "approve",
				body: "Self-approved.",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toMatch(
				/^holmes: jdoe-review wrote acme\/api#9, and GitHub lets no author approve/,
			);
			expect(restCalls("POST")).toEqual([]);
		});

		it("refuses a pull request in a repository no board serves before it reads the item", async () => {
			const { calls } = work();

			const result = await call("submit_review", {
				item: "initech/api#9",
				role: "holmes",
				decision: "approve",
				body: "Fine.",
			});

			expect(result).toMatchObject({
				isError: true,
				text: "initech/api is on no configured board",
			});
			expect(
				calls.filter(
					(entry) =>
						entry.operation === "ItemKind" ||
						entry.path.startsWith("/repos/initech/api"),
				),
			).toEqual([]);
		});

		it("refuses an item that does not exist before reading the pull request", async () => {
			const { restCalls } = work({
				graphql: {
					ItemKind: {
						status: 200,
						body: { data: { repository: { issueOrPullRequest: null } } },
					},
				},
				rest: { "GET /repos/acme/api/pulls/9": pull("jdoe") },
			});

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: "Fine.",
				pull_request: 9,
			});

			expect(result).toMatchObject({
				isError: true,
				text: "acme/api has no issue or pull request #7",
			});
			expect(restCalls("GET").map((entry) => entry.path)).not.toContain(
				"/repos/acme/api/pulls/9",
			);
			expect(restCalls("POST")).toEqual([]);
		});

		it.each(["watson", "lestrade", "nobody"])(
			"refuses %s, which is no review role, before any read, so a build bot never approves a pull request a person wrote",
			async (role) => {
				const { calls } = work({
					rest: {
						"GET /repos/acme/api/pulls/9": pull("mikebronner"),
						"POST /repos/acme/api/pulls/9/reviews": reviewReply("APPROVED"),
					},
				});

				const result = await call("submit_review", {
					item: "acme/api#9",
					role,
					decision: "approve",
					body: "Looks fine.",
				});

				expect(result).toMatchObject({
					isError: true,
					text: `${role} is not a review role, so it may not approve or request changes on a pull request`,
				});
				expect(
					calls.filter(
						(entry) =>
							entry.operation === "ItemKind" ||
							entry.path.startsWith("/repos/acme/api/pulls"),
					),
				).toEqual([]);
			},
		);

		it("refuses a review by the pull request's author before writing", async () => {
			const { restCalls } = work({
				rest: {
					"GET /repos/acme/api/pulls/9": pull("JDoe-Review"),
					"POST /repos/acme/api/pulls/9/reviews": reviewReply("APPROVED"),
				},
			});

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: "Self-approved.",
				pull_request: 9,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toMatch(
				/^holmes: jdoe-review wrote acme\/api#9, and GitHub lets no author approve/,
			);
			expect(restCalls("GET").map((entry) => entry.path)).toContain(
				"/repos/acme/api/pulls/9",
			);
			expect(restCalls("POST")).toEqual([]);
		});
	});

	describe("update_fields", () => {
		const boardWrites = ["SetFieldValue", "ClearFieldValue"];
		const target = { project: "PVT_acme4", item: "PVTI_7" };

		it("sets each writable field type by field and option name in any case", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: {
					notes: "Looks good",
					PRIORITY: "8",
					due: "2026-12-24",
					size: "m",
					SPRINT: "sprint 1",
				},
			});

			expect(result.json()).toMatchObject({
				item: "acme/api#7",
				applied: [
					{ field: "Notes", type: "TEXT", value: "Looks good" },
					{ field: "Priority", type: "NUMBER", value: 8 },
					{ field: "Due", type: "DATE", value: "2026-12-24" },
					{ field: "Size", type: "SINGLE_SELECT", value: "M" },
					{ field: "Sprint", type: "ITERATION", value: "Sprint 1" },
				],
				errors: [],
			});
			expect(operations(...boardWrites)).toEqual([
				[
					"SetFieldValue",
					{ ...target, field: "F_notes", value: { text: "Looks good" } },
				],
				[
					"SetFieldValue",
					{ ...target, field: "F_priority", value: { number: 8 } },
				],
				[
					"SetFieldValue",
					{ ...target, field: "F_due", value: { date: "2026-12-24" } },
				],
				[
					"SetFieldValue",
					{
						...target,
						field: "F_size",
						value: { singleSelectOptionId: "opt-M" },
					},
				],
				[
					"SetFieldValue",
					{ ...target, field: "F_sprint", value: { iterationId: "it1" } },
				],
			]);
			expectNoSecret(result.text);
		});

		it("takes an option or iteration id from get_item, and a number for text", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Size: "opt-S", Sprint: "it1", Notes: 42 },
			});

			expect(result.json().applied).toEqual([
				{ field: "Size", type: "SINGLE_SELECT", value: "S" },
				{ field: "Sprint", type: "ITERATION", value: "Sprint 1" },
				{ field: "Notes", type: "TEXT", value: "42" },
			]);
			expect(
				operations("SetFieldValue").map(([, variables]) => variables?.value),
			).toEqual([
				{ singleSelectOptionId: "opt-S" },
				{ iterationId: "it1" },
				{ text: "42" },
			]);
		});

		it("clears a value on request, and refuses to clear a field the API cannot set", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Notes: null, size: null, Title: null },
			});

			expect(result.json()).toMatchObject({
				applied: [
					{ field: "Notes", type: "TEXT", value: null },
					{ field: "Size", type: "SINGLE_SELECT", value: null },
				],
				errors: [
					{
						field: "Title",
						error: 'the field "Title" is TITLE, which the API cannot set',
					},
				],
			});
			expect(operations(...boardWrites)).toEqual([
				["ClearFieldValue", { ...target, field: "F_notes" }],
				["ClearFieldValue", { ...target, field: "F_size" }],
			]);
		});

		it("reports each field's result on its own", async () => {
			const { operations } = work({
				graphql: {
					SetFieldValue: ({ variables = {} }) =>
						variables.field === "F_notes"
							? {
									status: 200,
									body: { errors: [{ message: "Notes refused" }] },
								}
							: written("updateProjectV2ItemFieldValue", "projectV2Item"),
				},
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: {
					Priority: "high",
					Due: "2026-02-30",
					Size: "XL",
					Missing: "x",
					Title: "New",
					Notes: "ok",
					Sprint: "Sprint 1",
					sprint: "Sprint 1",
				},
			});

			expect(result.isError).toBe(false);
			expect(result.json()).toMatchObject({
				applied: [{ field: "Sprint", type: "ITERATION", value: "Sprint 1" }],
				errors: [
					{
						field: "Priority",
						error:
							'the field "Priority" is NUMBER, and its value must be a number',
					},
					{
						field: "Due",
						error:
							'the field "Due" is DATE, and its value must be a date as YYYY-MM-DD',
					},
					{
						field: "Size",
						error:
							'the field "Size" has no option named "XL". Its options are S, M.',
					},
					{ field: "Missing", error: 'the board has no field named "Missing"' },
					{
						field: "Title",
						error: 'the field "Title" is TITLE, which the API cannot set',
					},
					{ field: "Notes", error: "GraphQL request failed: Notes refused" },
					{
						field: "sprint",
						error: 'the field "Sprint" is named more than once',
					},
				],
				issue: {
					priority: "skipped: the board Priority was not set to a number",
				},
			});
			expect(
				operations(...boardWrites).map(([, variables]) => variables?.field),
			).toEqual(["F_notes", "F_sprint"]);
			expect(operations("SetIssueFieldValue")).toEqual([]);
		});

		it.each(["0x10", "0b11", "1e3", "Infinity", "8."])(
			"refuses the number %s that is not plain decimal, without writing",
			async (value) => {
				const { operations } = work();

				const result = await call("update_fields", {
					item: "acme/api#7",
					role: "watson",
					fields: { Priority: value },
				});

				expect(result.json()).toMatchObject({
					applied: [],
					errors: [
						{
							field: "Priority",
							error:
								'the field "Priority" is NUMBER, and its value must be a number',
						},
					],
				});
				expect(operations(...boardWrites)).toEqual([]);
			},
		);

		it.each([
			[" -2.5 ", -2.5],
			["13", 13],
		])("takes the plain decimal %j as %d", async (value, number) => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: value },
			});

			expect(result.json().applied).toEqual([
				{ field: "Priority", type: "NUMBER", value: number },
			]);
			expect(operations("SetFieldValue")).toEqual([
				[
					"SetFieldValue",
					{ ...target, field: "F_priority", value: { number } },
				],
			]);
		});

		it("refuses a second Type key and sets the first one only", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Type: "Bug", type: "PBI" },
			});

			expect(result.json()).toMatchObject({
				errors: [
					{ field: "type", error: 'the field "Type" is named more than once' },
				],
				issue: { type: "Bug" },
			});
			expect(operations("SetIssueType")).toEqual([
				["SetIssueType", { issue: "I_acme/api_7", type: "IT_bug" }],
			]);
		});

		it("refuses Status and the claim fields in any case, without writing", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: {
					status: "Backlog",
					"claimed BY": "watson:x",
					"Claimed at": null,
				},
			});

			expect(result.json()).toMatchObject({
				applied: [],
				errors: [
					{
						field: "status",
						error:
							'the field "Status" is set by move_item, which checks the role\'s transitions',
					},
					{
						field: "claimed BY",
						error:
							'the field "Claimed by" holds the claim, which only claim_item and release_item write',
					},
					{
						field: "Claimed at",
						error:
							'the field "Claimed at" holds the claim, which only claim_item and release_item write',
					},
				],
			});
			expect(operations(...boardWrites)).toEqual([]);
		});

		it("refuses an empty field list before any call", async () => {
			const { calls } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: {},
			});

			expect(result.isError).toBe(true);
			expect(result.text).toContain("name at least one field");
			expect(calls).toEqual([]);
		});

		it("sets the issue Priority by WSJF bucket and keeps an issue type already set", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: 8 },
			});

			expect(result.json()).toMatchObject({
				applied: [{ field: "Priority", value: 8 }],
				issue: {
					priority: "High",
					type: "kept: the issue already has the type Bug",
				},
			});
			expect(
				operations(
					"IssueFields",
					"SetIssueFieldValue",
					"IssueType",
					"SetIssueType",
				),
			).toEqual([
				["IssueFields", { owner: "acme", name: "api" }],
				[
					"SetIssueFieldValue",
					{ issue: "I_acme/api_7", field: "IF_priority", option: "IFO_High" },
				],
				["IssueType", { id: "I_acme/api_7" }],
			]);
		});

		it("sets a named issue type in any case without reading the current one", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { type: "bug" },
			});

			expect(result.json()).toEqual({
				item: "acme/api#7",
				applied: [],
				errors: [],
				issue: { type: "Bug" },
			});
			expect(operations("IssueType", "SetIssueType")).toEqual([
				["SetIssueType", { issue: "I_acme/api_7", type: "IT_bug" }],
			]);
		});

		it("defaults the issue type to PBI only when the issue has none", async () => {
			const { operations } = work({
				graphql: { IssueType: currentType(null) },
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Notes: "x" },
			});

			expect(result.json().issue).toEqual({ type: "PBI" });
			expect(operations("SetIssueType")).toEqual([
				["SetIssueType", { issue: "I_acme/api_7", type: "IT_pbi" }],
			]);
		});

		it("skips an issue type the owner does not have", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Type: "Epic" },
			});

			expect(result.json().issue).toEqual({
				type: 'skipped: no issue type named "Epic"',
			});
			expect(operations("SetIssueType")).toEqual([]);
		});

		it("refuses a Type that is not a name, and writes no issue type", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Type: null },
			});

			expect(result.json()).toMatchObject({
				errors: [
					{ field: "Type", error: "the issue Type takes an issue type name" },
				],
				issue: { type: "skipped: the Type is not an issue type name" },
			});
			expect(operations("IssueType", "SetIssueType")).toEqual([]);
		});

		it("keeps the board writes when the issue writes fail, and reports both", async () => {
			work({
				graphql: {
					SetIssueFieldValue: {
						status: 200,
						body: { errors: [{ message: "Issue fields are off" }] },
					},
					IssueType: currentType(null),
					SetIssueType: { status: 502, body: { message: "Bad gateway" } },
				},
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: 20 },
			});

			expect(result.isError).toBe(false);
			expect(result.json()).toMatchObject({
				applied: [{ field: "Priority", value: 20 }],
				errors: [],
				issue: {
					priority: "skipped: GraphQL request failed: Issue fields are off",
					type: "skipped: POST /graphql failed with 502: Bad gateway",
				},
			});
		});

		it.each([
			[[], "skipped: acme/api has no issue Priority field"],
			[
				[
					{
						__typename: "IssueFieldSingleSelect",
						id: "IF_priority",
						name: "priority",
						options: [{ id: "IFO_P0", name: "P0" }],
					},
				],
				"skipped: the issue Priority field has no Urgent, High, Medium or Low option",
			],
		])(
			"skips an issue Priority it cannot place (%#)",
			async (nodes, outcome) => {
				const { operations } = work({
					graphql: {
						IssueFields: {
							status: 200,
							body: { data: { repository: { issueFields: { nodes } } } },
						},
					},
				});

				const result = await call("update_fields", {
					item: "acme/api#7",
					role: "watson",
					fields: { Priority: 8 },
				});

				expect(result.json().issue.priority).toBe(outcome);
				expect(operations("SetIssueFieldValue")).toEqual([]);
			},
		);

		it("sets the issue Priority from the board field the fields map names", async () => {
			const { operations } = work({
				settings: settingsFile(withFields(acmeBoard, "      priority: wsjf")),
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: 20, WSJF: 8 },
			});

			expect(result.json()).toMatchObject({
				applied: [
					{ field: "Priority", value: 20 },
					{ field: "WSJF", value: 8 },
				],
				issue: { priority: "High" },
			});
			expect(operations("SetIssueFieldValue")).toEqual([
				[
					"SetIssueFieldValue",
					{ issue: "I_acme/api_7", field: "IF_priority", option: "IFO_High" },
				],
			]);
		});

		it("writes no issue Priority for a board Priority the fields map does not name", async () => {
			const { operations } = work({
				settings: settingsFile(withFields(acmeBoard, "      priority: WSJF")),
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: 20 },
			});

			expect(result.json().issue).not.toHaveProperty("priority");
			expect(operations("IssueFields", "SetIssueFieldValue")).toEqual([]);
		});

		it("names the mapped priority field when it is cleared", async () => {
			work({
				settings: settingsFile(withFields(acmeBoard, "      priority: WSJF")),
			});

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { WSJF: null },
			});

			expect(result.json().issue.priority).toBe(
				"skipped: the board WSJF was not set to a number",
			);
		});

		it("skips the issue Priority when the board Priority is cleared", async () => {
			const { operations } = work();

			const result = await call("update_fields", {
				item: "acme/api#7",
				role: "watson",
				fields: { Priority: null },
			});

			expect(result.json().issue.priority).toBe(
				"skipped: the board Priority was not set to a number",
			);
			expect(operations("IssueFields", "SetIssueFieldValue")).toEqual([]);
		});

		it("skips the issue writes on a user-owned repository, without asking", async () => {
			const { calls } = work({
				owner: "solo",
				settings: settingsFile(soloBoard),
				content: issue("solo/app", 7),
				projectItem: soloProjectItem([]),
			});

			const result = await call("update_fields", {
				item: "solo/app#7",
				role: "watson",
				fields: { Priority: 20, Type: "Bug" },
			});

			const skipped =
				"skipped: solo/app is user-owned, and only an organization's repositories have issue types and issue fields";
			expect(result.json()).toMatchObject({
				applied: [{ field: "Priority", value: 20 }],
				issue: { priority: skipped, type: skipped },
			});
			expect(
				calls.filter((entry) => /Issue/.test(entry.operation ?? "")),
			).toEqual([]);
		});

		it("skips the issue writes on a pull request", async () => {
			const { calls } = work({
				content: issue("acme/api", 9, { kind: "PullRequest" }),
			});

			const result = await call("update_fields", {
				item: "acme/api#9",
				role: "watson",
				fields: { Priority: 20 },
			});

			const skipped =
				"skipped: acme/api#9 is a pull request, and only an issue has an issue type and issue fields";
			expect(result.json().issue).toEqual({ priority: skipped, type: skipped });
			expect(
				calls.filter((entry) => /Issue/.test(entry.operation ?? "")),
			).toEqual([]);
		});
	});

	describe("acceptance-criteria tools", () => {
		const marker = "<!-- acceptance-criteria -->";
		const heading = `${marker}\n\n## Acceptance Criteria\n\n`;
		const commentsPath = "/repos/acme/api/issues/7/comments";
		const issueUrl = "https://github.com/acme/api/issues/7";

		interface Comment {
			id: number;
			html_url: string;
			body: string;
			user: { login: string; type: string };
		}
		const comment = (id: number, login: string, body: string): Comment => ({
			id,
			html_url: `${issueUrl}#issuecomment-${id}`,
			body,
			user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
		});
		const filler = (count: number, from = 1) =>
			Array.from({ length: count }, (_, index) =>
				comment(from + index, "someone", `Note ${from + index}.`),
			);

		function thread(
			batches: Comment[][],
			options: Parameters<typeof work>[0] = {},
		) {
			const patches = batches
				.flat()
				.map((entry): [string, Reply] => [
					`PATCH /repos/acme/api/issues/comments/${entry.id}`,
					{ status: 200, body: comment(entry.id, "jdoe", "") },
				]);
			const fakeRun = work({
				...options,
				rest: {
					[`GET ${commentsPath}`]: (entry) => ({
						status: 200,
						body:
							batches[
								Number(new URLSearchParams(entry.search).get("page")) - 1
							] ?? [],
					}),
					[`POST ${commentsPath}`]: {
						status: 201,
						body: comment(900, "jdoe", ""),
					},
					...Object.fromEntries(patches),
					...options.rest,
				},
			});
			return {
				...fakeRun,
				listed: () =>
					fakeRun
						.restCalls("GET")
						.filter((entry) => entry.path === commentsPath)
						.map((entry) => entry.search),
				writes: () =>
					[...fakeRun.restCalls("POST"), ...fakeRun.restCalls("PATCH")].filter(
						(entry) => entry.path.startsWith("/repos/"),
					),
			};
		}

		const markers = (text: string) =>
			text.match(/workbench-board:role=/g)?.length ?? 0;

		describe("set_acceptance_criteria", () => {
			it("creates the managed comment in the exact format when the issue has none", async () => {
				const { listed, writes } = thread([[comment(1, "someone", "Hi.")]]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "lestrade",
					criteria: "\n  - [ ] one\n- [ ] two  \n\n",
				});

				expect(result.json()).toEqual({
					ok: true,
					item: "acme/api#7",
					role: "lestrade",
					comment_action: "created",
					comment_id: 900,
					url: `${issueUrl}#issuecomment-900`,
				});
				expect(listed()).toEqual(["?per_page=100&page=1"]);
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "POST",
						path: commentsPath,
						auth: buildToken,
						body: {
							body: `${heading}- [ ] one\n- [ ] two${footer("lestrade")}`,
						},
					}),
				]);
				expectNoSecret(result.text);
			});

			it("updates the managed comment, keeping ticks only for unchanged texts and one role marker", async () => {
				const { writes } = thread([
					[
						comment(
							42,
							"jdoe-review",
							`${heading}- [x] kept\n- [X] old wording\n- [ ] open${footer("holmes")}`,
						),
					],
				]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "lestrade",
					criteria:
						"- [ ] open\n- [ ] new wording\n- [ ] kept\n- [x] caller ticked",
				});

				expect(result.json()).toMatchObject({
					comment_action: "updated",
					comment_id: 42,
				});
				const body = `${heading}- [ ] open\n- [ ] new wording\n- [x] kept\n- [x] caller ticked${footer("lestrade")}`;
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/42",
						auth: buildToken,
						body: { body },
					}),
				]);
				expect(markers(body)).toBe(1);
			});

			it("reads every page and updates the first managed comment", async () => {
				const { listed, writes } = thread([
					filler(100),
					[...filler(99, 101), comment(200, "jdoe", `${heading}- [x] a`)],
					[comment(300, "jdoe", `${heading}- [ ] a`)],
				]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.json()).toMatchObject({ comment_id: 200 });
				expect(listed()).toEqual([
					"?per_page=100&page=1",
					"?per_page=100&page=2",
					"?per_page=100&page=3",
				]);
				expect(writes()).toEqual([
					expect.objectContaining({
						path: "/repos/acme/api/issues/comments/200",
						body: { body: `${heading}- [x] a${footer("watson")}` },
					}),
				]);
			});

			it("counts only a marker first line by one of the board's identities", async () => {
				const { writes } = thread([
					[
						comment(1, "mallory", `${heading}- [x] a`),
						comment(2, "jdoe-reviewer", `${heading}- [x] a`),
						comment(3, "jdoe[bot]", `${heading}- [x] a`),
						comment(4, "jdoe", `Note.\n${marker}\n\n- [x] a`),
						comment(5, "JDOE-Review", `\n  ${marker} \r\n\n- [x] a`),
					],
				]);

				await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/5",
						body: { body: `${heading}- [x] a${footer("watson")}` },
					}),
				]);
			});

			it("creates a new comment, with no ticks carried, when only others wrote a marker comment", async () => {
				const { writes } = thread([
					[comment(1, "mallory", `${heading}- [x] a`)],
					[],
				]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.json()).toMatchObject({ comment_action: "created" });
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "POST",
						body: { body: `${heading}- [ ] a${footer("watson")}` },
					}),
				]);
			});

			it("refuses new criteria that cannot be parsed before listing the comments", async () => {
				const { listed, writes } = thread([[]]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a \ud800",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"The new acceptance criteria could not be parsed. Nothing was written.",
				);
				expect(listed()).toEqual([]);
				expect(writes()).toEqual([]);
			});

			it("refuses an existing managed comment that cannot be parsed", async () => {
				const { listed, writes } = thread([
					[comment(42, "jdoe", `${heading}- [x] a \ud800`)],
				]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"The existing acceptance-criteria comment of item acme/api#7 could not be parsed. Nothing was written.",
				);
				expect(listed()).toEqual(["?per_page=100&page=1"]);
				expect(writes()).toEqual([]);
			});

			it("refuses when a page of comments cannot be listed", async () => {
				const { writes } = thread([filler(100)], {
					rest: {
						[`GET ${commentsPath}`]: (entry) =>
							entry.search.endsWith("page=1")
								? { status: 200, body: filler(100) }
								: { status: 502, body: { message: "Bad Gateway" } },
					},
				});

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					`The comments of item acme/api#7 could not be listed: GET ${commentsPath} failed with 502: Bad Gateway. Nothing was written.`,
				);
				expect(writes()).toEqual([]);
			});

			it("reports a write GitHub refuses", async () => {
				thread([[comment(42, "jdoe", `${heading}- [ ] a`)]], {
					rest: {
						"PATCH /repos/acme/api/issues/comments/42": {
							status: 403,
							body: { message: "Forbidden" },
						},
					},
				});

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"The acceptance-criteria comment of item acme/api#7 could not be written: PATCH /repos/acme/api/issues/comments/42 failed with 403: Forbidden.",
				);
			});

			it("refuses criteria marked as another role's, without writing", async () => {
				const { writes } = thread([[]]);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a\n<!-- workbench-board:role=holmes -->",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"watson: the body is already marked as written by the holmes role",
				);
				expect(writes()).toEqual([]);
			});

			it.each(["", " \n\t "])(
				"refuses empty criteria (%j) before any call",
				async (criteria) => {
					const { calls } = thread([[]]);

					const result = await call("set_acceptance_criteria", {
						item: "acme/api#7",
						role: "watson",
						criteria,
					});

					expect(result.isError).toBe(true);
					expect(result.text).toContain("the criteria must not be empty");
					expect(calls).toEqual([]);
				},
			);
		});

		describe("tick_acceptance_criteria", () => {
			const fence = "```";
			const ac = `${heading}- [ ] one\r\n* [ ] two  \n- [x] one\n${fence}\n- [ ] fenced\n- [ ] two\n${fence}\n> - [ ] three${footer("lestrade")}`;

			it("ticks every line with a named text by changing only its box", async () => {
				const { writes } = thread([[comment(42, "jdoe", ac)]]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["one", "two"],
				});

				expect(result.json()).toEqual({
					ok: true,
					item: "acme/api#7",
					role: "watson",
					ticked: ["one", "two"],
					already_ticked: [],
					comment_action: "updated",
					comment_id: 42,
					url: `${issueUrl}#issuecomment-42`,
				});
				const body = `${heading}- [x] one\r\n* [x] two  \n- [x] one\n${fence}\n- [ ] fenced\n- [ ] two\n${fence}\n> - [ ] three${footer("lestrade")}`;
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/42",
						auth: buildToken,
						body: { body },
					}),
				]);
				expect(markers(body)).toBe(1);
			});

			it("trims and de-duplicates the texts and reports those already ticked", async () => {
				const { writes } = thread([
					[comment(42, "jdoe", `${heading}- [x] done\n- [X] done\n- [ ] open`)],
				]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["done", " open\n", "open"],
				});

				expect(result.json()).toMatchObject({
					ticked: ["open"],
					already_ticked: ["done"],
					comment_action: "updated",
				});
				expect(writes()).toEqual([
					expect.objectContaining({
						body: { body: `${heading}- [x] done\n- [X] done\n- [x] open` },
					}),
				]);
			});

			it("writes nothing when every named text is already ticked", async () => {
				const { writes } = thread([
					[comment(42, "jdoe", `${heading}- [x] done\n- [ ] open`)],
				]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["done"],
				});

				expect(result.json()).toMatchObject({
					ticked: [],
					already_ticked: ["done"],
					comment_action: "unchanged",
					comment_id: 42,
				});
				expect(writes()).toEqual([]);
			});

			it("ticks nothing when any named text is missing, a fenced one included", async () => {
				const { writes } = thread([[comment(42, "jdoe", ac)]]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["one", "fenced", "gone"],
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					'These criteria are not in the acceptance-criteria comment of item acme/api#7: "fenced", "gone". Nothing was ticked.',
				);
				expect(writes()).toEqual([]);
			});

			it("ticks nothing when only others wrote a marker comment", async () => {
				const { listed, writes } = thread([
					filler(100),
					[comment(101, "mallory", ac)],
				]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["one"],
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"Item acme/api#7 has no managed acceptance-criteria comment. Nothing was ticked.",
				);
				expect(listed()).toHaveLength(2);
				expect(writes()).toEqual([]);
			});

			it("ticks nothing when a page of comments cannot be listed", async () => {
				const { writes } = thread([], {
					rest: {
						[`GET ${commentsPath}`]: (entry) =>
							entry.search.endsWith("page=1")
								? {
										status: 200,
										body: [...filler(99), comment(100, "jdoe", ac)],
									}
								: { status: 502, body: { message: "Bad Gateway" } },
					},
				});

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["one"],
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					`The comments of item acme/api#7 could not be listed: GET ${commentsPath} failed with 502: Bad Gateway. Nothing was ticked.`,
				);
				expect(writes()).toEqual([]);
			});

			it("ticks nothing when the managed comment cannot be parsed", async () => {
				const { writes } = thread([
					[comment(42, "jdoe", `${heading}- [ ] one \udc00`)],
				]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["one"],
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"The acceptance-criteria comment of item acme/api#7 could not be parsed. Nothing was ticked.",
				);
				expect(writes()).toEqual([]);
			});

			it.each([
				[[], "name at least one criterion to tick"],
				[["one", " \t"], "a criterion must not be empty"],
			])("refuses %j before any call", async (criteria, message) => {
				const { calls } = thread([[comment(42, "jdoe", ac)]]);

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toContain(message);
				expect(calls).toEqual([]);
			});
		});

		describe("when a role acts as its App and names a token fallback", () => {
			const pem = generateKeyPairSync("rsa", { modulusLength: 2048 })
				.privateKey.export({ type: "pkcs1", format: "pem" })
				.toString();
			const installationToken = `ghs_${"I2".repeat(18)}`;
			const appSettings = settingsFile(acmeBoard)
				.replace(
					"identities:",
					`identities:
  build-app:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: workbench-board
        account: build-app
      env: BUILD_APP_KEY`,
				)
				.replace(
					"kind: build\n    identity: build-token",
					"kind: build\n    identity: build-app\n    fallback: build-token",
				)
				.replace(
					"kind: triage\n    identity: build-token",
					"kind: triage\n    identity: review-token",
				);
			const asApp = (env: Record<string, string> = ciEnv) => ({
				settings: appSettings,
				env: { ...env, BUILD_APP_KEY: pem },
				rest: {
					"GET /orgs/acme/installation": { status: 200, body: { id: 42 } },
					"POST /app/installations/42/access_tokens": {
						status: 201,
						body: {
							token: installationToken,
							expires_at: new Date(Date.now() + 3_600_000).toISOString(),
						},
					},
					"GET /app": { status: 200, body: { slug: "acme-build" } },
				},
			});
			const byFallback = () => [
				[
					comment(1, "mallory", `${heading}- [x] a`),
					comment(42, "jdoe", `${heading}- [x] a\n- [ ] b${footer("watson")}`),
				],
			];

			it("set updates the managed comment its fallback login wrote", async () => {
				const { writes } = thread(byFallback(), asApp());

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a\n- [ ] b",
				});

				expect(result.json()).toMatchObject({
					comment_action: "updated",
					comment_id: 42,
				});
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/42",
						auth: installationToken,
						body: { body: `${heading}- [x] a\n- [ ] b${footer("watson")}` },
					}),
				]);
				expectNoSecret(result.text);
				expect(result.text).not.toContain(installationToken);
			});

			it("tick finds the managed comment its fallback login wrote", async () => {
				const { writes } = thread(byFallback(), asApp());

				const result = await call("tick_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: ["b"],
				});

				expect(result.json()).toMatchObject({
					ticked: ["b"],
					comment_action: "updated",
					comment_id: 42,
				});
				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/42",
						auth: installationToken,
						body: { body: `${heading}- [x] a\n- [x] b${footer("watson")}` },
					}),
				]);
			});

			it("set trusts a comment its App wrote while the role acts as its fallback", async () => {
				const { writes } = thread(
					[[comment(42, "acme-build[bot]", `${heading}- [x] a`)]],
					{
						...asApp(),
						rest: {
							...asApp().rest,
							"GET /orgs/acme/installation": {
								status: 404,
								body: { message: "Not Found" },
							},
						},
					},
				);

				await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(writes()).toEqual([
					expect.objectContaining({
						method: "PATCH",
						path: "/repos/acme/api/issues/comments/42",
						auth: buildToken,
						body: { body: `${heading}- [x] a${footer("watson")}` },
					}),
				]);
			});

			it("refuses when a fallback login cannot be resolved, naming only roles", async () => {
				const { listed, writes } = thread(
					byFallback(),
					asApp({
						CI: "true",
						GITHUB_TOKEN: settingsToken,
						REVIEW_TOKEN: reviewToken,
					}),
				);

				const result = await call("set_acceptance_criteria", {
					item: "acme/api#7",
					role: "watson",
					criteria: "- [ ] a",
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					"The identity of the 'watson' role could not be resolved, so the managed acceptance-criteria comment cannot be told apart. Nothing was written.",
				);
				expect(result.text).not.toContain("BUILD_TOKEN");
				expect(listed()).toEqual([]);
				expect(writes()).toEqual([]);
			});
		});

		it.each([
			["set_acceptance_criteria", { criteria: "- [ ] a" }, "written"],
			["tick_acceptance_criteria", { criteria: ["a"] }, "ticked"],
		])(
			"%s refuses a pull request before listing or writing",
			async (tool, args, nothing) => {
				const { listed, writes } = thread(
					[[comment(42, "jdoe", `${heading}- [ ] a`)]],
					{ content: issue("acme/api", 7, { kind: "PullRequest" }) },
				);

				const result = await call(tool, {
					item: "acme/api#7",
					role: "watson",
					...args,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					`Item acme/api#7 is not an issue, and acceptance criteria live only on issues. Nothing was ${nothing}.`,
				);
				expect(listed()).toEqual([]);
				expect(writes()).toEqual([]);
			},
		);

		it.each([
			["set_acceptance_criteria", { criteria: "- [ ] a \ud800" }, "written"],
			["tick_acceptance_criteria", { criteria: ["a"] }, "ticked"],
		])(
			"%s refuses first when a board identity cannot be resolved, naming no variable",
			async (tool, args, nothing) => {
				const { listed, writes } = thread(
					[[comment(42, "jdoe", `${heading}- [ ] a`)]],
					{
						env: {
							CI: "true",
							GITHUB_TOKEN: settingsToken,
							BUILD_TOKEN: buildToken,
						},
					},
				);

				const result = await call(tool, {
					item: "acme/api#7",
					role: "watson",
					...args,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(
					`The identity of the 'holmes' role could not be resolved, so the managed acceptance-criteria comment cannot be told apart. Nothing was ${nothing}.`,
				);
				expect(result.text).not.toContain("REVIEW_TOKEN");
				expect(listed()).toEqual([]);
				expect(writes()).toEqual([]);
			},
		);
	});

	describe("create_issue", () => {
		const issuesPath = "/repos/acme/api/issues";
		const createdReply = (repo: string, number: number): Reply => ({
			status: 201,
			body: {
				number,
				html_url: `https://github.com/${repo}/issues/${number}`,
				node_id: `I_new${number}`,
			},
		});
		const projectReply = (id: string): Reply => ({
			status: 200,
			body: { data: { repositoryOwner: { projectV2: { id } } } },
		});
		const addedReply: Reply = {
			status: 200,
			body: { data: { addProjectV2ItemById: { item: { id: "PVTI_new" } } } },
		};

		function creating(options: Parameters<typeof work>[0] = {}) {
			return work({
				...options,
				rest: {
					[`POST ${issuesPath}`]: createdReply("acme/api", 12),
					...options.rest,
				},
				graphql: {
					ProjectId: projectReply("PVT_acme4"),
					AddProjectItem: addedReply,
					...options.graphql,
				},
			});
		}
		const create = (args: Record<string, unknown> = {}) =>
			call("create_issue", {
				repo: "acme/api",
				role: "lestrade",
				title: "Add a dark mode",
				body: "Users ask for a dark mode.",
				...args,
			});
		const issueWrites = [
			"IssueType",
			"IssueTypes",
			"SetIssueType",
			"ProjectId",
			"AddProjectItem",
			"SetFieldValue",
		];

		it("creates the issue as the role with a marked body, types it PBI and adds it to the repo's board", async () => {
			const { restCalls, operations, calls } = creating();

			const result = await create();

			expect(result.json()).toEqual({
				created: true,
				item: "acme/api#12",
				url: "https://github.com/acme/api/issues/12",
				type: "PBI",
				board: { board: "acme#4", added: true, item_id: "PVTI_new" },
			});
			expect(restCalls("POST")).toEqual([
				expect.objectContaining({
					path: issuesPath,
					auth: buildToken,
					body: {
						title: "Add a dark mode",
						body: `Users ask for a dark mode.${footer("lestrade")}`,
					},
				}),
			]);
			expect(operations(...issueWrites)).toEqual([
				["IssueTypes", { owner: "acme", name: "api" }],
				["SetIssueType", { issue: "I_new12", type: "IT_pbi" }],
				["ProjectId", { owner: "acme", number: 4 }],
				["AddProjectItem", { project: "PVT_acme4", content: "I_new12" }],
			]);
			expect(
				calls
					.filter((entry) => entry.operation !== undefined)
					.every((entry) => entry.auth === buildToken),
			).toBe(true);
			expectNoSecret(result.text);
		});

		it("sets a named type in any case", async () => {
			const { operations } = creating();

			const result = await create({ type: "bUG" });

			expect(result.json().type).toBe("Bug");
			expect(operations("SetIssueType")).toEqual([
				["SetIssueType", { issue: "I_new12", type: "IT_bug" }],
			]);
		});

		it("reports an unknown type as skipped, and still adds the issue to the board", async () => {
			const { operations } = creating();

			const result = await create({ type: "Epic" });

			expect(result.json()).toMatchObject({
				created: true,
				type: 'skipped: no issue type named "Epic"',
				board: { added: true },
			});
			expect(operations("SetIssueType")).toEqual([]);
			expect(operations("AddProjectItem")).toHaveLength(1);
		});

		it("reports a failed type write as skipped, and still adds the issue to the board", async () => {
			creating({
				graphql: {
					SetIssueType: {
						status: 200,
						body: { errors: [{ message: "Type refused" }] },
					},
				},
			});

			const result = await create();

			expect(result.json()).toMatchObject({
				created: true,
				type: "skipped: GraphQL request failed: Type refused",
				board: { added: true, item_id: "PVTI_new" },
			});
		});

		it("skips the type on a user-owned repository, without asking, and adds the issue to that owner's board", async () => {
			const { operations } = creating({
				owner: "solo",
				settings: settingsFile(soloBoard),
				rest: { "POST /repos/solo/app/issues": createdReply("solo/app", 5) },
				graphql: { ProjectId: projectReply("PVT_solo3") },
			});

			const result = await create({ repo: "solo/app", type: "Bug" });

			expect(result.json()).toEqual({
				created: true,
				item: "solo/app#5",
				url: "https://github.com/solo/app/issues/5",
				type: "skipped: solo/app is user-owned, and only an organization's repositories have issue types",
				board: { board: "solo#3", added: true, item_id: "PVTI_new" },
			});
			expect(operations(...issueWrites)).toEqual([
				["ProjectId", { owner: "solo", number: 3 }],
				["AddProjectItem", { project: "PVT_solo3", content: "I_new5" }],
			]);
		});

		it.each([
			[
				"the add fails",
				{
					AddProjectItem: {
						status: 200,
						body: { errors: [{ message: "Project refused" }] },
					},
				},
				"GraphQL request failed: Project refused",
			],
			[
				"the board cannot be found",
				{
					ProjectId: {
						status: 200,
						body: { data: { repositoryOwner: { projectV2: null } } },
					},
				},
				`GitHub finds no project acme#4 that build-token can read`,
			],
		])(
			"reports the issue as created when %s, without failing the call",
			async (_case, graphql, error) => {
				const { operations } = creating({ graphql });

				const result = await create();

				expect(result.isError).toBe(false);
				expect(result.json()).toEqual({
					created: true,
					item: "acme/api#12",
					url: "https://github.com/acme/api/issues/12",
					type: "PBI",
					board: { board: "acme#4", added: false, error },
				});
				expect(operations("SetFieldValue")).toEqual([]);
			},
		);

		it.each([
			["acme/other", "acme/other is on no configured board"],
			["initech/api", "initech/api is on no configured board"],
		])(
			"refuses %s, a repo no board serves, before anything is written",
			async (repo, message) => {
				const { calls } = creating();

				const result = await create({ repo });

				expect(result).toMatchObject({ isError: true, text: message });
				expect(
					calls.filter(
						(entry) => entry.method !== "GET" || entry.operation !== undefined,
					),
				).toEqual([]);
			},
		);

		it("refuses a body marked as another role's before anything is written", async () => {
			const { restCalls, operations } = creating();

			const result = await create({
				body: "Text <!-- workbench-board:role=holmes -->",
			});

			expect(result).toMatchObject({
				isError: true,
				text: "lestrade: the body is already marked as written by the holmes role",
			});
			expect(restCalls("POST")).toEqual([]);
			expect(operations(...issueWrites)).toEqual([]);
		});

		const unknown =
			"GitHub gave no clear answer to creating the issue in acme/api, so it may or may not exist. Look for it in acme/api before you create it again.";

		it.each([
			[
				"a 502",
				{
					status: 502,
					body: { message: `Bad gateway at upstream-7 ${buildToken}` },
				},
			],
			["a 500", { status: 500, body: { message: "Internal error 7f3a" } }],
			[
				"a 201 that names no issue",
				{ status: 201, body: { html_url: "https://github.com/x" } },
			],
		])(
			"never reports success, and shows no HTTP detail, after %s",
			async (_case, reply: Reply) => {
				const { operations } = creating({
					rest: { [`POST ${issuesPath}`]: reply },
				});

				const result = await create();

				expect(result).toMatchObject({ isError: true, text: unknown });
				expect(operations(...issueWrites)).toEqual([]);
				expectNoSecret(result.text);
			},
		);

		it("never reports success when GitHub cannot be reached for the create", async () => {
			const { operations } = creating({
				rest: {
					[`POST ${issuesPath}`]: () => Promise.reject(new Error("reset")),
				},
			});

			const result = await create();

			expect(result).toMatchObject({ isError: true, text: unknown });
			expect(operations(...issueWrites)).toEqual([]);
		});

		it("passes on a refusal GitHub gives with a 4xx, as a known failure", async () => {
			creating({
				rest: {
					[`POST ${issuesPath}`]: {
						status: 410,
						body: { message: "Issues are disabled for this repo" },
					},
				},
			});

			const result = await create();

			expect(result).toMatchObject({
				isError: true,
				text: "POST /repos/acme/api/issues failed with 410: Issues are disabled for this repo",
			});
		});
	});

	describe("add_blocked_by", () => {
		const issueNode = (repo: string, number: number) => ({
			number,
			repository: { nameWithOwner: repo },
		});
		const blockedReply = (
			nodes: { number: number; repository: { nameWithOwner: string } }[],
			totalCount = nodes.length,
		): Reply => ({
			status: 200,
			body: {
				data: {
					repository: {
						issue: { id: "I_blocked7", blockedBy: { totalCount, nodes } },
					},
				},
			},
		});
		const idRoute =
			(missing: number[]): Route =>
			(entry) => {
				const number = Number(entry.variables?.number);
				return missing.includes(number)
					? {
							status: 200,
							body: {
								errors: [{ type: "NOT_FOUND", message: "Could not resolve." }],
							},
						}
					: {
							status: 200,
							body: { data: { repository: { issue: { id: `I_${number}` } } } },
						};
			};
		const blockedWritten: Route = (entry) =>
			entry.variables?.blocking === "I_9"
				? { status: 200, body: { errors: [{ message: "Blocker refused" }] } }
				: written("addBlockedBy", "issue");

		it("writes new blockers once each, keeps existing ones, and reports each number", async () => {
			const { operations } = work({
				graphql: {
					BlockedBy: blockedReply([
						issueNode("acme/api", 4),
						issueNode("acme/web", 3),
					]),
					IssueId: idRoute([8]),
					AddBlockedBy: blockedWritten,
				},
			});

			const result = await call("add_blocked_by", {
				item: "acme/api#7",
				role: "lestrade",
				blocked_by: [3, 4, 3, 7, 8, 9, 5],
			});

			expect(result.json()).toEqual({
				ok: false,
				item: "acme/api#7",
				blocked_by_written: [3, 5],
				skipped_existing: [4],
				failed: [
					{ number: 7, reason: "an issue cannot block itself" },
					{ number: 8, reason: "acme/api has no issue #8" },
					{ number: 9, reason: "GraphQL request failed: Blocker refused" },
				],
			});
			expect(operations("BlockedBy", "IssueId", "AddBlockedBy")).toEqual([
				["BlockedBy", { owner: "acme", name: "api", number: 7 }],
				["IssueId", { owner: "acme", name: "api", number: 3 }],
				["AddBlockedBy", { issue: "I_blocked7", blocking: "I_3" }],
				["IssueId", { owner: "acme", name: "api", number: 8 }],
				["IssueId", { owner: "acme", name: "api", number: 9 }],
				["AddBlockedBy", { issue: "I_blocked7", blocking: "I_9" }],
				["IssueId", { owner: "acme", name: "api", number: 5 }],
				["AddBlockedBy", { issue: "I_blocked7", blocking: "I_5" }],
			]);
		});

		it("is ok and writes nothing when every blocker already exists", async () => {
			const { operations } = work({
				graphql: { BlockedBy: blockedReply([issueNode("acme/api", 4)]) },
			});

			const result = await call("add_blocked_by", {
				item: "acme/api#7",
				role: "lestrade",
				blocked_by: [4],
			});

			expect(result.json()).toEqual({
				ok: true,
				item: "acme/api#7",
				blocked_by_written: [],
				skipped_existing: [4],
				failed: [],
			});
			expect(operations("IssueId", "AddBlockedBy")).toEqual([]);
		});

		it.each([
			[
				"GitHub finds no such issue",
				{
					status: 200,
					body: {
						errors: [{ type: "NOT_FOUND", message: "Could not resolve." }],
					},
				},
				"acme/api has no issue #7, so no blocker was written",
			],
			[
				"the answer has no issue",
				{ status: 200, body: { data: { repository: { issue: null } } } },
				"acme/api has no issue #7, so no blocker was written",
			],
			[
				"its blockers are more than one answer lists",
				blockedReply([issueNode("acme/api", 4)], 51),
				"acme/api#7 has more blockers than one answer lists, so its existing blockers are unknown",
			],
		])(
			"refuses the call when %s, and writes nothing",
			async (_case, reply: Reply, message) => {
				const { operations } = work({ graphql: { BlockedBy: reply } });

				const result = await call("add_blocked_by", {
					item: "acme/api#7",
					role: "lestrade",
					blocked_by: [3],
				});

				expect(result).toMatchObject({ isError: true, text: message });
				expect(operations("IssueId", "AddBlockedBy")).toEqual([]);
			},
		);

		it.each(readFailures)(
			"refuses the call, not as a missing issue, when the blocked issue's read gets %s",
			async (_case, route, message) => {
				const { operations } = work({ graphql: { BlockedBy: route } });

				const result = await call("add_blocked_by", {
					item: "acme/api#7",
					role: "lestrade",
					blocked_by: [3],
				});

				expect(result).toMatchObject({ isError: true, text: message });
				expect(result.text).not.toContain("has no issue");
				expect(operations("IssueId", "AddBlockedBy")).toEqual([]);
			},
		);

		it("reports a blocker whose read gets a 5xx as failed, and still writes the others", async () => {
			const { operations } = work({
				graphql: {
					BlockedBy: blockedReply([]),
					IssueId: (entry) =>
						entry.variables?.number === 4
							? {
									status: 503,
									body: { message: `Unavailable ${buildToken}` },
								}
							: idRoute([])(entry),
					AddBlockedBy: written("addBlockedBy", "issue"),
				},
			});

			const result = await call("add_blocked_by", {
				item: "acme/api#7",
				role: "lestrade",
				blocked_by: [3, 4, 5],
			});

			expect(result.json()).toEqual({
				ok: false,
				item: "acme/api#7",
				blocked_by_written: [3, 5],
				skipped_existing: [],
				failed: [
					{
						number: 4,
						reason:
							"POST /graphql failed with 503: GitHub's message was withheld because it looked like it held a secret",
					},
				],
			});
			expect(operations("AddBlockedBy")).toEqual([
				["AddBlockedBy", { issue: "I_blocked7", blocking: "I_3" }],
				["AddBlockedBy", { issue: "I_blocked7", blocking: "I_5" }],
			]);
			expectNoSecret(result.text);
		});

		it("refuses a repo no board serves before anything is read or written", async () => {
			const { operations } = work();

			const result = await call("add_blocked_by", {
				item: "acme/other#7",
				role: "lestrade",
				blocked_by: [3],
			});

			expect(result).toMatchObject({
				isError: true,
				text: "acme/other is on no configured board",
			});
			expect(operations("BlockedBy", "IssueId", "AddBlockedBy")).toEqual([]);
		});

		it("refuses an empty list of numbers", async () => {
			work();

			const result = await call("add_blocked_by", {
				item: "acme/api#7",
				role: "lestrade",
				blocked_by: [],
			});

			expect(result.isError).toBe(true);
			expect(result.text).toContain("name at least one issue number");
		});
	});

	describe("close_as_duplicate", () => {
		const issueState = (
			number: number,
			state: string,
			stateReason: string | null,
			duplicateOf: string | null = null,
		): Reply => ({
			status: 200,
			body: {
				data: {
					repository: {
						issue: {
							id: `I_${number}`,
							state,
							stateReason,
							duplicateOf: duplicateOf === null ? null : { id: duplicateOf },
						},
					},
				},
			},
		});
		const notFound: Reply = {
			status: 200,
			body: { errors: [{ type: "NOT_FOUND", message: "Could not resolve." }] },
		};
		const states: Record<number, Reply> = {
			2: issueState(2, "OPEN", null),
			3: issueState(3, "CLOSED", "DUPLICATE", "I_1"),
			4: notFound,
			5: issueState(5, "OPEN", null),
			6: issueState(6, "CLOSED", "DUPLICATE", "I_99"),
			7: issueState(7, "CLOSED", "DUPLICATE"),
			8: issueState(8, "CLOSED", "COMPLETED", "I_1"),
			9: issueState(9, "OPEN", null, "I_1"),
		};
		const canonicalRoute: Route = (entry) =>
			entry.variables?.number === 1
				? {
						status: 200,
						body: { data: { repository: { issue: { id: "I_1" } } } },
					}
				: notFound;

		it("closes each duplicate linked to the canonical, skips existing links, and reports each number", async () => {
			const { operations } = work({
				graphql: {
					IssueId: canonicalRoute,
					DuplicateState: (entry) =>
						states[Number(entry.variables?.number)] ?? notFound,
					CloseAsDuplicate: (entry) =>
						entry.variables?.issue === "I_5"
							? {
									status: 200,
									body: { errors: [{ message: "Close refused" }] },
								}
							: written("closeIssue", "issue"),
				},
			});

			const result = await call("close_as_duplicate", {
				item: "acme/api#1",
				role: "lestrade",
				duplicates: [2, 3, 2, 1, 4, 5, 6, 7, 8, 9],
			});

			expect(result.json()).toEqual({
				ok: false,
				item: "acme/api#1",
				closed_as_duplicate: [2, 6, 7, 8, 9],
				skipped_existing: [3],
				failed: [
					{ number: 1, reason: "an issue cannot be a duplicate of itself" },
					{ number: 4, reason: "acme/api has no issue #4" },
					{ number: 5, reason: "GraphQL request failed: Close refused" },
				],
			});
			expect(operations("IssueId", "CloseAsDuplicate")).toEqual([
				["IssueId", { owner: "acme", name: "api", number: 1 }],
				...[2, 5, 6, 7, 8, 9].map((number) => [
					"CloseAsDuplicate",
					{ issue: `I_${number}`, canonical: "I_1" },
				]),
			]);
			expect(
				operations("DuplicateState").map(([, variables]) => variables?.number),
			).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
		});

		it("reports a rerun in skipped_existing, read from the duplicateOf that GitHub's closeIssue sets", async () => {
			let closed = false;
			const { calls } = work({
				graphql: {
					IssueId: canonicalRoute,
					DuplicateState: (entry) => {
						const query = String((entry.body as { query?: string }).query);
						if (
							!/issue\(number: \$number\) \{[^}]*duplicateOf \{ id \}/.test(
								query,
							)
						) {
							return {
								status: 200,
								body: { errors: [{ message: "duplicateOf not selected" }] },
							};
						}
						return closed
							? issueState(6, "CLOSED", "DUPLICATE", "I_1")
							: issueState(6, "OPEN", null);
					},
					CloseAsDuplicate: () => {
						closed = true;
						return written("closeIssue", "issue");
					},
				},
			});
			const close = () =>
				call("close_as_duplicate", {
					item: "acme/api#1",
					role: "lestrade",
					duplicates: [6],
				});

			const first = await close();
			const rerun = await close();

			expect(first.json()).toMatchObject({
				ok: true,
				closed_as_duplicate: [6],
				skipped_existing: [],
			});
			expect(rerun.json()).toEqual({
				ok: true,
				item: "acme/api#1",
				closed_as_duplicate: [],
				skipped_existing: [6],
				failed: [],
			});
			expect(
				calls.filter((entry) => entry.operation === "CloseAsDuplicate"),
			).toHaveLength(1);
		});

		it("is ok and closes nothing when every duplicate is already linked", async () => {
			const { operations } = work({
				graphql: {
					IssueId: canonicalRoute,
					DuplicateState: states[3] as Reply,
				},
			});

			const result = await call("close_as_duplicate", {
				item: "acme/api#1",
				role: "lestrade",
				duplicates: [3],
			});

			expect(result.json()).toEqual({
				ok: true,
				item: "acme/api#1",
				closed_as_duplicate: [],
				skipped_existing: [3],
				failed: [],
			});
			expect(operations("CloseAsDuplicate")).toEqual([]);
		});

		it.each([
			["GitHub finds no such issue", notFound],
			[
				"the answer has no issue",
				{ status: 200, body: { data: { repository: null } } },
			],
		])(
			"refuses the call when %s for the canonical, and closes nothing",
			async (_case, reply: Reply) => {
				const { operations } = work({ graphql: { IssueId: reply } });

				const result = await call("close_as_duplicate", {
					item: "acme/api#1",
					role: "lestrade",
					duplicates: [2],
				});

				expect(result).toMatchObject({
					isError: true,
					text: "acme/api has no issue #1, so no issue was closed",
				});
				expect(operations("DuplicateState", "CloseAsDuplicate")).toEqual([]);
			},
		);

		it.each(readFailures)(
			"refuses the call, not as a missing issue, when the canonical's read gets %s",
			async (_case, route, message) => {
				const { operations } = work({ graphql: { IssueId: route } });

				const result = await call("close_as_duplicate", {
					item: "acme/api#1",
					role: "lestrade",
					duplicates: [2],
				});

				expect(result).toMatchObject({ isError: true, text: message });
				expect(result.text).not.toContain("has no issue");
				expect(operations("DuplicateState", "CloseAsDuplicate")).toEqual([]);
			},
		);

		it("reports a duplicate whose read gets a 5xx as failed, and still closes the others", async () => {
			const { operations } = work({
				graphql: {
					IssueId: canonicalRoute,
					DuplicateState: (entry) =>
						entry.variables?.number === 5
							? { status: 500, body: { message: "Server error" } }
							: (states[Number(entry.variables?.number)] ?? notFound),
					CloseAsDuplicate: written("closeIssue", "issue"),
				},
			});

			const result = await call("close_as_duplicate", {
				item: "acme/api#1",
				role: "lestrade",
				duplicates: [2, 5, 6],
			});

			expect(result.json()).toEqual({
				ok: false,
				item: "acme/api#1",
				closed_as_duplicate: [2, 6],
				skipped_existing: [],
				failed: [
					{ number: 5, reason: "POST /graphql failed with 500: Server error" },
				],
			});
			expect(operations("CloseAsDuplicate")).toEqual([
				["CloseAsDuplicate", { issue: "I_2", canonical: "I_1" }],
				["CloseAsDuplicate", { issue: "I_6", canonical: "I_1" }],
			]);
		});

		it("refuses a repo no board serves before anything is read or written", async () => {
			const { operations } = work();

			const result = await call("close_as_duplicate", {
				item: "initech/api#1",
				role: "lestrade",
				duplicates: [2],
			});

			expect(result).toMatchObject({
				isError: true,
				text: "initech/api is on no configured board",
			});
			expect(
				operations("IssueId", "DuplicateState", "CloseAsDuplicate"),
			).toEqual([]);
		});
	});

	describe("credential errors", () => {
		const unavailable = "the identity of the watson role is not available";

		it.each([
			["get_item", {}],
			["claim_item", {}],
			["update_fields", { fields: { Notes: "x" } }],
			["add_comment", { body: "Hello." }],
			["set_acceptance_criteria", { criteria: "- [ ] works" }],
			["tick_acceptance_criteria", { criteria: ["works"] }],
			["create_issue", { repo: "acme/api", title: "A title", body: "A body." }],
			["add_blocked_by", { blocked_by: [3] }],
			["close_as_duplicate", { duplicates: [3] }],
		])(
			"%s says which role's identity is not available, never which variable",
			async (tool, args) => {
				const { restCalls } = work({
					env: {
						CI: "true",
						GITHUB_TOKEN: settingsToken,
						REVIEW_TOKEN: reviewToken,
					},
				});

				const result = await call(tool, {
					item: "acme/api#7",
					role: "watson",
					...args,
				});

				expect(result.isError).toBe(true);
				expect(result.text).toBe(unavailable);
				expect(result.text).not.toContain("BUILD_TOKEN");
				expect(
					restCalls("POST").filter(
						(entry) => entry.path === "/repos/acme/api/issues",
					),
				).toEqual([]);
			},
		);

		it("submit_review says the review role's identity is not available, never which variable", async () => {
			const { restCalls } = work({
				env: {
					CI: "true",
					GITHUB_TOKEN: settingsToken,
					BUILD_TOKEN: buildToken,
				},
			});

			const result = await call("submit_review", {
				item: "acme/api#7",
				role: "holmes",
				decision: "approve",
				body: "Fine.",
				pull_request: 9,
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"the identity of the holmes role is not available",
			);
			expect(result.text).not.toContain("REVIEW_TOKEN");
			expect(restCalls("POST")).toEqual([]);
		});

		const appIdentity = `build-token:
    mode: app
    appId: 1002
    privateKey:
      keychain:
        service: probe-service
        account: probe-account
      env: PROBE_KEY`;
		const asApp = settingsFile(acmeBoard).replace(
			"build-token:\n    mode: token\n    env: BUILD_TOKEN",
			appIdentity,
		);
		const local = {
			env: {},
			commands: { "gh auth token --hostname github.com": ghActive },
		};

		it.each([
			[
				"a variable that holds no token",
				{ env: { ...ciEnv, BUILD_TOKEN: "not a token" } },
				["BUILD_TOKEN"],
			],
			[
				"a gh login with no token",
				{
					...local,
					settings: settingsFile(acmeBoard).replace(
						"env: BUILD_TOKEN",
						"env: BUILD_TOKEN\n    login: probe-login",
					),
				},
				["probe-login", "gh "],
			],
			[
				"a Keychain entry that cannot be read",
				{ ...local, settings: asApp },
				["probe-service", "probe-account", "Keychain"],
			],
			[
				"a key variable that holds no key",
				{ env: { ...ciEnv, PROBE_KEY: "not a key" }, settings: asApp },
				["PROBE_KEY", "RSA"],
			],
		])("hides %s", async (_case, options, hidden) => {
			work(options);

			const result = await call("get_item", {
				item: "acme/api#7",
				role: "watson",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(unavailable);
			for (const name of hidden) expect(result.text).not.toContain(name);
		});

		it("hides the settings reader's variable", async () => {
			work({ env: { CI: "true", BUILD_TOKEN: buildToken } });

			const result = await call("get_item", {
				item: "acme/api#7",
				role: "watson",
			});

			expect(result.isError).toBe(true);
			expect(result.text).toBe(
				"the credentials of the settings reader are not available",
			);
			expect(result.text).not.toContain("GITHUB_TOKEN");
		});
	});
});

describe("priorityBucket", () => {
	const options = (...names: string[]) =>
		names.map((name) => ({ id: `IFO_${name}`, name }));
	const all = options("Urgent", "High", "Medium", "Low");

	it.each([
		[100, "Urgent"],
		[13, "Urgent"],
		[12.99, "High"],
		[6, "High"],
		[5.99, "Medium"],
		[3, "Medium"],
		[2.99, "Low"],
		[0, "Low"],
		[-4, "Low"],
	])("puts a WSJF of %d in %s", (wsjf, name) => {
		expect(priorityBucket(all, wsjf)).toEqual({ id: `IFO_${name}`, name });
	});

	it("matches the option names in any case", () => {
		expect(priorityBucket(options("high"), 8)).toEqual({
			id: "IFO_high",
			name: "high",
		});
	});

	it.each([
		[8, ["Urgent", "Medium", "Low"], "Urgent"],
		[4, ["High", "Low"], "High"],
		[20, ["Medium", "Low"], "Medium"],
		[20, ["Low"], "Low"],
		[1, ["Urgent"], "Urgent"],
	])(
		"takes the nearest bucket, the higher one first, for %d among %j",
		(wsjf, names, name) => {
			expect(priorityBucket(options(...names), wsjf)?.name).toBe(name);
		},
	);

	it("finds no bucket among options with no bucket name", () => {
		expect(priorityBucket([], 8)).toBeUndefined();
		expect(priorityBucket(options("P0", "P1"), 8)).toBeUndefined();
	});
});

describe("next_items", () => {
	const minutesAgo = (minutes: number) =>
		new Date(Date.now() - minutes * 60_000).toISOString();

	interface LaneEntry {
		id: string;
		status: string | null;
		content: unknown;
		by?: string | null;
		at?: string | null;
		claimValue?: unknown;
	}

	function lanePage(entries: LaneEntry[], next: string | null = null): Reply {
		return {
			status: 200,
			body: {
				data: {
					repositoryOwner: {
						projectV2: {
							items: {
								pageInfo: { hasNextPage: next !== null, endCursor: next },
								nodes: entries.map((entry) => ({
									id: entry.id,
									status: entry.status === null ? null : { name: entry.status },
									claimedBy:
										entry.claimValue ??
										(entry.by === undefined || entry.by === null
											? null
											: { text: entry.by }),
									claimedAt:
										entry.at === undefined || entry.at === null
											? null
											: { text: entry.at },
									content: entry.content,
								})),
							},
						},
					},
				},
			},
		};
	}

	const open = (number: number) => ({
		number,
		title: `Blocker ${number}`,
		url: `https://github.com/acme/api/issues/${number}`,
		state: "OPEN",
		repository: { nameWithOwner: "acme/api" },
	});
	const closed = (number: number) => ({ ...open(number), state: "CLOSED" });

	function pull(
		options: {
			state?: string;
			branch?: string | null;
			messages?: string[];
			author?: string;
		} = {},
	) {
		return {
			state: options.state ?? "OPEN",
			headRefName: options.branch === undefined ? "feature/x" : options.branch,
			author: { login: options.author ?? "jdoe" },
			commits: {
				nodes: (options.messages ?? ["fix: things"]).map((message) => ({
					commit: { message },
				})),
			},
		};
	}

	function enrichment(
		options: {
			priority?: unknown;
			blockers?: unknown[];
			blockerTotal?: number;
			pulls?: unknown[];
			pullTotal?: number;
		} = {},
	): Reply {
		const blockers = options.blockers ?? [];
		const pulls = options.pulls ?? [];
		return {
			status: 200,
			body: {
				data: {
					node: {
						priority: "priority" in options ? options.priority : { number: 5 },
						content: {
							blockedBy: {
								totalCount: options.blockerTotal ?? blockers.length,
								nodes: blockers,
							},
							closedByPullRequestsReferences: {
								totalCount: options.pullTotal ?? pulls.length,
								nodes: pulls,
							},
						},
					},
				},
			},
		};
	}

	function acme(
		entries: LaneEntry[],
		enrichments: Record<string, Reply> = {},
		env: Record<string, string> = { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
	) {
		return fake({
			env,
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				LaneItems: lanePage(entries),
				PickEnrichment: (entry) =>
					enrichments[String(entry.variables?.item)] ?? enrichment(),
			},
		});
	}

	const enriched = (calls: Call[]) =>
		calls
			.filter((entry) => entry.operation === "PickEnrichment")
			.map((entry) => entry.variables?.item);

	async function pick(args: Record<string, unknown> = {}) {
		const result = await call("next_items", { role: "watson", ...args });
		expect(result.isError, result.text).toBe(false);
		expectNoSecret(result.text);
		return result.json() as {
			items: {
				key: string;
				priority: number | null;
				blocked_by: unknown[];
				has_open_blockers: boolean;
				claim: unknown;
			}[];
			enrichment_errors?: { item: string; error: string }[];
		};
	}

	const keys = (picked: { items: { key: string }[] }) =>
		picked.items.map((item) => item.key);

	const backlog = (
		id: string,
		number: number,
		extra: Partial<LaneEntry> = {},
	) => ({
		id,
		status: "Backlog",
		content: issue("acme/api", number, {
			created: `2026-11-${String(number).padStart(2, "0")}T00:00:00Z`,
		}),
		...extra,
	});

	it("reads the lane with the claim field names as variables and enriches each candidate as the role", async () => {
		const { calls } = acme([backlog("n1", 1)]);

		const picked = await pick();

		expect(keys(picked)).toEqual(["acme/api#1"]);
		expect(picked.items[0]).toMatchObject({
			key: "acme/api#1",
			logical_state: "backlog",
			priority: 5,
			blocked_by: [],
			has_open_blockers: false,
			claim: null,
		});
		const graphql = calls.filter((entry) => entry.operation !== undefined);
		expect(
			graphql.map((entry) => [entry.operation, entry.auth, entry.variables]),
		).toEqual([
			[
				"LaneItems",
				buildToken,
				{
					owner: "acme",
					number: 4,
					after: null,
					by: "Claimed by",
					at: "Claimed at",
				},
			],
			["PickEnrichment", buildToken, { item: "n1", priority: "Priority" }],
		]);
	});

	it("reads the priority from the board field the fields map names", async () => {
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: {
				[settingsRoute("acme")]: contents(
					settingsFile(withFields(acmeBoard, "      priority: WSJF")),
				),
			},
			graphql: {
				LaneItems: lanePage([backlog("n1", 1)]),
				PickEnrichment: enrichment({ priority: { number: 9 } }),
			},
		});

		const picked = await pick();

		expect(picked.items[0]?.priority).toBe(9);
		expect(
			calls
				.filter((entry) => entry.operation === "PickEnrichment")
				.map((entry) => entry.variables),
		).toEqual([{ item: "n1", priority: "WSJF" }]);
	});

	it("returns one item by default, up to the limit, and refuses a limit outside 1 to 25", async () => {
		acme([1, 2, 3].map((number) => backlog(`n${number}`, number)));

		expect(keys(await pick())).toEqual(["acme/api#1"]);
		expect(keys(await pick({ limit: 2 }))).toEqual([
			"acme/api#1",
			"acme/api#2",
		]);
		expect(keys(await pick({ limit: 25 }))).toHaveLength(3);
		for (const limit of [0, 26]) {
			const result = await call("next_items", { role: "watson", limit });
			expect(result.isError).toBe(true);
		}
	});

	it("keeps only issues in the role's lane", async () => {
		const { calls } = acme([
			{ id: "t", status: "Inbox", content: issue("acme/api", 1) },
			{ id: "none", status: null, content: issue("acme/api", 2) },
			{ id: "b", status: "Backlog", content: issue("acme/api", 3) },
			{ id: "d", status: "In progress", content: issue("acme/api", 4) },
			{ id: "r", status: "In review", content: issue("acme/api", 5) },
			{
				id: "pr",
				status: "In progress",
				content: issue("acme/api", 6, { kind: "PullRequest" }),
			},
			{ id: "x", status: "Elsewhere", content: issue("acme/api", 7) },
		]);

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["acme/api#4", "acme/api#3"]);
		expect(enriched(calls).sort()).toEqual(["b", "d"]);
	});

	const approvedEntries = [
		{ id: "ap", status: "Approved", content: issue("acme/api", 1) },
		backlog("b", 2),
		{ id: "d", status: "In progress", content: issue("acme/api", 3) },
	];

	function approvedBoard(settings: string) {
		return fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: { [settingsRoute("acme")]: contents(settings) },
			graphql: {
				LaneItems: lanePage(approvedEntries),
				PickEnrichment: enrichment(),
			},
		});
	}

	it("never picks a state outside a named lane, though a transition starts there", async () => {
		const { calls } = approvedBoard(approvedFile("[backlog, development]"));

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["acme/api#3", "acme/api#2"]);
		expect(enriched(calls).sort()).toEqual(["b", "d"]);
	});

	it("picks from every transition's from-state when no lane is named", async () => {
		approvedBoard(approvedFile());

		expect(keys(await pick({ limit: 25 }))).toEqual([
			"acme/api#1",
			"acme/api#3",
			"acme/api#2",
		]);
	});

	it("counts an item with no Status as the first state, in a lane that starts there", async () => {
		acme([{ id: "none", status: null, content: issue("acme/api", 2) }]);

		const result = await call("next_items", { role: "lestrade" });

		expect(
			result.json().items.map((item: { key: string }) => item.key),
		).toEqual(["acme/api#2"]);
	});

	it("sets aside a freshly claimed item before any enrichment read", async () => {
		const { calls } = acme([
			backlog("n1", 1, { by: "holmes:abc", at: minutesAgo(5) }),
			backlog("n2", 2),
		]);

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["acme/api#2"]);
		expect(enriched(calls)).toEqual(["n2"]);
	});

	it("sets aside a claim whose time cannot be read, or is in the future", async () => {
		const { calls } = acme([
			backlog("n1", 1, { by: "holmes:abc", at: null }),
			backlog("n2", 2, { by: "holmes:abc", at: "soon" }),
			backlog("n3", 3, { by: "holmes:abc", at: minutesAgo(-60) }),
		]);

		expect(keys(await pick({ limit: 25 }))).toEqual([]);
		expect(enriched(calls)).toEqual([]);
	});

	it("counts a stale claim as unclaimed and says it is stale", async () => {
		const at = minutesAgo(241);
		acme([backlog("n1", 1, { by: "holmes:abc", at })]);

		const picked = await pick();

		expect(keys(picked)).toEqual(["acme/api#1"]);
		expect(picked.items[0]?.claim).toEqual({
			by: "holmes:abc",
			at,
			stale: true,
		});
	});

	it("keeps a freshly claimed item when claimed items are requested", async () => {
		const at = minutesAgo(5);
		const { calls } = acme([backlog("n1", 1, { by: "watson:abc", at })]);

		const picked = await pick({ include_claimed: true });

		expect(keys(picked)).toEqual(["acme/api#1"]);
		expect(picked.items[0]?.claim).toEqual({
			by: "watson:abc",
			at,
			stale: false,
		});
		expect(enriched(calls)).toEqual(["n1"]);
	});

	it("refuses a claim field that is not a text field", async () => {
		acme([backlog("n1", 1, { claimValue: {} })]);

		const result = await call("next_items", { role: "watson" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe(
			'the claim field "Claimed by" on acme#4 is not a text field',
		);
	});

	it("leaves out an item whose enrichment is unknown and names it", async () => {
		acme(
			[1, 2, 3, 4, 5].map((number) => backlog(`n${number}`, number)),
			{
				n1: { status: 502, body: { message: "Bad gateway" } },
				n2: { status: 200, body: { data: { node: null } } },
				n3: {
					status: 200,
					body: { data: { node: { priority: null, content: {} } } },
				},
				n4: enrichment({
					blockers: Array.from({ length: 50 }, (_, index) =>
						closed(index + 100),
					),
					blockerTotal: 51,
				}),
			},
		);

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["acme/api#5"]);
		expect(picked.enrichment_errors?.map((entry) => entry.item)).toEqual([
			"acme/api#1",
			"acme/api#2",
			"acme/api#3",
			"acme/api#4",
		]);
		expect(picked.enrichment_errors?.[1]?.error).toBe(
			"GitHub's next-item answer names no issue",
		);
		expect(picked.enrichment_errors?.[3]?.error).toBe(
			"it has more blockers than one answer lists",
		);
	});

	it("leaves out an item with an open blocker and keeps one whose blockers are closed", async () => {
		acme([backlog("n1", 1), backlog("n2", 2)], {
			n1: enrichment({ blockers: [closed(20), open(21)] }),
			n2: enrichment({ blockers: [closed(22)] }),
		});

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["acme/api#2"]);
		expect(picked.items[0]?.blocked_by).toEqual([
			{
				item: "acme/api#22",
				title: "Blocker 22",
				url: "https://github.com/acme/api/issues/22",
				state: "CLOSED",
			},
		]);
		expect(picked.enrichment_errors).toBeUndefined();
	});

	it.each([
		["a branch under the role's prefix", pull({ branch: "watson/7-fix" })],
		[
			"a whole-line branch marker",
			pull({ messages: ["feat: x\n\nWatson-Branch: #7"] }),
		],
		[
			"a branch marker with the role in any case",
			pull({ messages: ["WATSON-Branch: #7\r\n"] }),
		],
		[
			"a start-work commit",
			pull({ messages: ["fix: a", "chore: start work on #7"] }),
		],
		["a closed pull request", pull({ state: "CLOSED" })],
		["a merged pull request", pull({ state: "MERGED" })],
	])("keeps an item whose linked pull request is %s", async (_, linked) => {
		acme([backlog("n7", 7)], { n7: enrichment({ pulls: [linked] }) });

		expect(keys(await pick())).toEqual(["acme/api#7"]);
	});

	it.each([
		["on another branch", pull({ branch: "feature/7" })],
		["on another role's prefix", pull({ branch: "holmes/7" })],
		["on a prefix without the slash", pull({ branch: "watson-7" })],
		["on the role's prefix in another case", pull({ branch: "Watson/7" })],
		["authored by the role's login", pull({ author: "watson-bot[bot]" })],
		["marked for another issue", pull({ messages: ["Watson-Branch: #70"] })],
		["marked inside a line", pull({ messages: ["see Watson-Branch: #7"] })],
		["marked by another role", pull({ messages: ["Holmes-Branch: #7"] })],
		[
			"with a start-work line for another issue",
			pull({ messages: ["chore: start work on #8"] }),
		],
		[
			"with no branch or commits",
			{ state: "OPEN", headRefName: null, commits: null },
		],
		["missing entirely", null],
	])(
		"leaves out an item with an open linked pull request %s",
		async (_, linked) => {
			acme([backlog("n7", 7)], { n7: enrichment({ pulls: [linked] }) });

			const picked = await pick();

			expect(keys(picked)).toEqual([]);
			expect(picked.enrichment_errors).toBeUndefined();
		},
	);

	it("leaves out an item with more linked pull requests than one answer lists", async () => {
		acme([backlog("n7", 7)], {
			n7: enrichment({ pulls: [pull({ branch: "watson/7" })], pullTotal: 21 }),
		});

		expect(keys(await pick())).toEqual([]);
	});

	it("keeps an item when one linked pull request is the role's own and a foreign one is closed", async () => {
		acme([backlog("n7", 7)], {
			n7: enrichment({
				pulls: [pull({ branch: "watson/7" }), pull({ state: "CLOSED" })],
			}),
		});

		expect(keys(await pick())).toEqual(["acme/api#7"]);
	});

	it("orders states further along first, then priority highest first with none last, then oldest first", async () => {
		const development = (id: string, number: number) => ({
			...backlog(id, number),
			status: "In progress",
		});
		acme(
			[
				backlog("b1", 1),
				backlog("b2", 2),
				backlog("b3", 3),
				backlog("b4", 4),
				development("d5", 5),
				development("d6", 6),
			],
			{
				b1: enrichment({ priority: null }),
				b2: enrichment({ priority: { number: 3 } }),
				b3: enrichment({ priority: { number: 8 } }),
				b4: enrichment({ priority: { number: 8.9 } }),
				d5: enrichment({ priority: null }),
				d6: enrichment({ priority: { number: 1 } }),
			},
		);

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual([
			"acme/api#6",
			"acme/api#5",
			"acme/api#3",
			"acme/api#4",
			"acme/api#2",
			"acme/api#1",
		]);
		expect(picked.items.map((item) => item.priority)).toEqual([
			1,
			null,
			8,
			8,
			3,
			null,
		]);
	});

	it("reads no priority from a Priority field that is not a number", async () => {
		acme([backlog("n1", 1)], { n1: enrichment({ priority: {} }) });

		expect((await pick()).items[0]?.priority).toBeNull();
	});

	it("enriches the states further along first and stops once the limit is met", async () => {
		const { calls } = acme([
			backlog("b1", 1),
			{ ...backlog("d2", 2), status: "In progress" },
			{ ...backlog("d3", 3), status: "In progress" },
		]);

		expect(keys(await pick())).toEqual(["acme/api#2"]);
		expect(enriched(calls).sort()).toEqual(["d2", "d3"]);
	});

	it("enriches only the oldest 100 candidates", async () => {
		const entries = Array.from({ length: 101 }, (_, index) => ({
			id: `n${index}`,
			status: "Backlog",
			content: issue("acme/api", index + 1, {
				created: new Date(
					Date.UTC(2026, 0, 1) + (100 - index) * 60_000,
				).toISOString(),
			}),
		}));
		const { calls } = acme(entries);

		const picked = await pick({ limit: 25 });

		expect(enriched(calls)).toHaveLength(100);
		expect(enriched(calls)).not.toContain("n0");
		expect(keys(picked)[0]).toBe("acme/api#101");
	});

	it("enriches at most ten candidates at a time", async () => {
		let active = 0;
		let peak = 0;
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme" },
			rest: { [settingsRoute("acme")]: contents(settingsFile(acmeBoard)) },
			graphql: {
				LaneItems: lanePage(
					Array.from({ length: 25 }, (_, index) =>
						backlog(`n${index}`, index + 1),
					),
				),
				PickEnrichment: async () => {
					active += 1;
					peak = Math.max(peak, active);
					await new Promise((resolve) => setTimeout(resolve, 5));
					active -= 1;
					return enrichment();
				},
			},
		});

		expect(keys(await pick({ limit: 25 }))).toHaveLength(25);
		expect(peak).toBe(10);
	});

	it("ranks states by their distance from the end of the role's lane on each item's own board", async () => {
		const settings = (
			owner: string,
			statuses: string,
			transitions: string,
		) => `boards:
  - owner: ${owner}
    ownerType: organization
    project: 1
    repos: [${owner}/app]
    statuses:
${statuses}
identities:
  build-token:
    mode: token
    env: BUILD_TOKEN
roles:
  watson:
    kind: build
    identity: build-token
    transitions:
${transitions}
claims:
  staleAfterMinutes: 240
`;
		const entry = (owner: string, number: number, status: string) => ({
			id: `${owner}-${number}`,
			status,
			content: issue(`${owner}/app`, number, {
				created: `2026-11-${String(number).padStart(2, "0")}T00:00:00Z`,
			}),
		});
		const { calls } = fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
			rest: {
				[settingsRoute("acme")]: contents(
					settings(
						"acme",
						"      ready: Ready\n      in-progress: Doing",
						"      - from: in-progress\n        to: ready",
					),
				),
				[settingsRoute("globex")]: contents(
					settings(
						"globex",
						"      backlog: Backlog\n      triage: Inbox\n      ready: Ready\n      in-progress: Doing",
						"      - from: ready\n        to: in-progress\n      - from: in-progress\n        to: ready",
					),
				),
			},
			graphql: {
				LaneItems: (call) =>
					call.variables?.owner === "acme"
						? lanePage([entry("acme", 3, "Doing")])
						: lanePage([
								entry("globex", 1, "Ready"),
								entry("globex", 2, "Doing"),
							]),
				PickEnrichment: (call) =>
					enrichment({
						priority: {
							number: { "acme-3": 1, "globex-1": 9, "globex-2": 5 }[
								String(call.variables?.item)
							],
						},
					}),
			},
		});

		expect(keys(await pick({ limit: 1 }))).toEqual(["globex/app#2"]);
		expect(enriched(calls).sort()).toEqual(["acme-3", "globex-2"]);
		expect(keys(await pick({ limit: 25 }))).toEqual([
			"globex/app#2",
			"acme/app#3",
			"globex/app#1",
		]);
	});

	it("picks across the loaded boards as each board's own role", async () => {
		fake({
			env: { ...ciEnv, WORKBENCH_BOARD_OWNERS: "acme globex" },
			rest: {
				[settingsRoute("acme")]: contents(settingsFile(acmeBoard)),
				[settingsRoute("globex")]: contents(settingsFile(globexBoard)),
			},
			graphql: {
				LaneItems: (entry) =>
					entry.variables?.owner === "acme"
						? lanePage([backlog("a1", 1)])
						: lanePage([
								{
									id: "g1",
									status: "Doing",
									content: issue("globex/portal", 9, {
										created: "2026-11-20T00:00:00Z",
									}),
								},
							]),
				PickEnrichment: enrichment(),
			},
		});

		const picked = await pick({ limit: 25 });

		expect(keys(picked)).toEqual(["globex/portal#9", "acme/api#1"]);
	});

	it("refuses a role that no loaded board defines", async () => {
		acme([backlog("n1", 1)]);

		const result = await call("next_items", { role: "moriarty" });

		expect(result.isError).toBe(true);
		expect(result.text).toBe("no configured board has a role named moriarty");
	});
});
