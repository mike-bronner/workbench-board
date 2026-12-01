import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BoardError } from "../src/board/model.js";

vi.mock("../src/action/board.js", () => ({
	boardChore: async () => {
		throw new BoardError("the board chore broke");
	},
}));

const { runAction } = await import("../src/action/run.js");

const output: string[] = [];

const settings = `boards:
  - owner: acme
    ownerType: organization
    project: 4
    repos: [acme/api]
    statuses:
      triage: Inbox
identities:
  triage-token:
    mode: token
    env: TRIAGE_TOKEN
roles:
  lestrade:
    kind: triage
    identity: triage-token
    transitions: []
claims:
  staleAfterMinutes: 60
`;

beforeEach(() => {
	output.length = 0;
	vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
		output.push(String(chunk));
		return true;
	});
	for (const [name, value] of Object.entries({
		GITHUB_ACTIONS: "true",
		GITHUB_TOKEN: `ghp_${"S5".repeat(18)}`,
		TRIAGE_TOKEN: `ghp_${"T6".repeat(18)}`,
		INPUT_OWNER: "acme",
		INPUT_CHORES: "flare, board, claims",
		CI: undefined,
		WORKBENCH_BOARD_OWNERS: undefined,
	})) {
		vi.stubEnv(name, value);
	}
	vi.stubGlobal("fetch", async (input: string | URL) => {
		const url = new URL(String(input));
		if (url.pathname === "/repos/acme/.github/contents/.workbench-board.yml") {
			return new Response(
				JSON.stringify({
					type: "file",
					encoding: "base64",
					content: Buffer.from(settings).toString("base64"),
				}),
				{ status: 200 },
			);
		}
		return new Response(
			JSON.stringify({
				data: {
					repositoryOwner: {
						projectV2: {
							items: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: [],
							},
						},
					},
				},
			}),
			{ status: 200 },
		);
	});
});

afterEach(() => {
	vi.restoreAllMocks();
});

it("goes on with the later chores when one throws, and fails the run with the chore's name and reason", async () => {
	expect(await runAction()).toBe(1);
	expect(output.join("")).toBe(
		[
			"flare: the settings map no Flare project, so nothing was read",
			"board: the board chore broke",
			"claims: acme#4: read 0 items, 0 stale claims older than 60 minutes",
			"claims: cleared 0 stale claims",
			"",
		].join("\n"),
	);
});
