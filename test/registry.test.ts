import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createBoardRegistry,
	missingPerListing,
	missingRecheckMs,
} from "../src/board/registry.js";
import type { GitHubClient } from "../src/github/client.js";
import { GitHubError } from "../src/github/http.js";

type Answer = "missing" | "error" | "file";

const start = Date.UTC(2026, 0, 5, 9);

const settingsFile = (owner: string) => `
boards:
  - owner: ${owner}
    ownerType: organization
    project: 1
    repos: [${owner}/api]
    statuses: { backlog: Backlog, review: In review }
identities:
  build-token: { mode: token, env: BUILD_TOKEN }
roles:
  watson:
    kind: build
    identity: build-token
    transitions: [{ from: backlog, to: review }]
claims:
  staleAfterMinutes: 60
`;

function fakeGitHub(answers: Record<string, Answer[]>) {
	const reads: string[] = [];
	const rest = async (_method: string, path: string) => {
		const owner = /^\/repos\/([^/]+)\//.exec(path)?.[1] ?? "";
		reads.push(owner);
		const queue = answers[owner] ?? ["missing"];
		const answer = (queue.length > 1 ? queue.shift() : queue[0]) ?? "missing";
		if (answer === "missing") throw new GitHubError("Not Found", 404);
		if (answer === "error") throw new GitHubError("GitHub failed", 502);
		return {
			type: "file",
			encoding: "base64",
			content: Buffer.from(settingsFile(owner)).toString("base64"),
		};
	};
	const client = {
		forToken: () => ({ identity: "the settings reader", rest }),
	} as unknown as GitHubClient;
	return { client, reads };
}

const ownersOf = (boards: { owner: string }[]) =>
	boards.map((board) => board.owner);

const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

beforeEach(() => {
	vi.stubEnv("WORKBENCH_BOARD_OWNERS", undefined);
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(start);
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe("a missing settings file", () => {
	it("is looked up again on a later call, and a file that loaded is remembered", async () => {
		const { client, reads } = fakeGitHub({ acme: ["missing", "file"] });
		const registry = createBoardRegistry(client, new Map());

		expect(await registry.boardFor("acme/api")).toBeNull();
		expect((await registry.boardFor("acme/api"))?.owner).toBe("acme");
		expect((await registry.ownerBoards("acme")).length).toBe(1);

		expect(reads).toEqual(["acme", "acme"]);
	});

	it("is looked up on each call while it stays missing", async () => {
		const { client, reads } = fakeGitHub({
			acme: ["missing", "missing", "file"],
		});
		const registry = createBoardRegistry(client, new Map());

		expect(await registry.boardFor("acme/api")).toBeNull();
		expect(await registry.boardFor("acme/api")).toBeNull();
		expect((await registry.boardFor("acme/api"))?.owner).toBe("acme");

		expect(reads).toEqual(["acme", "acme", "acme"]);
	});

	it("puts a board in a later listing once its owner's file is merged", async () => {
		const { client } = fakeGitHub({ acme: ["missing", "file"] });
		const registry = createBoardRegistry(client, new Map());

		await registry.boardFor("acme/api");
		later(missingRecheckMs);
		const { boards, failures } = await registry.loadedBoards();

		expect(ownersOf(boards)).toEqual(["acme"]);
		expect(failures).toEqual([]);
	});

	it("names the owner as a failure while GitHub fails, then lists its board", async () => {
		const { client, reads } = fakeGitHub({
			acme: ["missing", "error", "file"],
		});
		const registry = createBoardRegistry(client, new Map());

		await registry.boardFor("acme/api");
		later(missingRecheckMs);
		const failing = await registry.loadedBoards();
		later(missingRecheckMs);
		const listed = await registry.loadedBoards();

		expect(failing.boards).toEqual([]);
		expect(failing.failures).toEqual([
			{ owner: "acme", error: expect.any(GitHubError) },
		]);
		expect(failing.failures[0]?.error).toMatchObject({ status: 502 });
		expect(ownersOf(listed.boards)).toEqual(["acme"]);
		expect(listed.failures).toEqual([]);
		expect(reads).toEqual(["acme", "acme", "acme"]);
	});
});

describe("listings bound the lookups of missing settings files", () => {
	const owners = ["o1", "o2", "o3", "o4", "o5", "o6", "o7", "o8"];

	it(`read at most ${missingPerListing} missing owners a listing, the longest unchecked first, and none checked within ${missingRecheckMs} ms`, async () => {
		const { client, reads } = fakeGitHub({});
		const registry = createBoardRegistry(client, new Map());
		for (const owner of owners) {
			await registry.boardFor(`${owner}/api`);
			later(1);
		}
		reads.length = 0;

		await registry.loadedBoards();
		const fresh = reads.splice(0);
		later(missingRecheckMs);
		await registry.loadedBoards();
		const first = reads.splice(0);
		await registry.loadedBoards();
		const rest = reads.splice(0);
		await registry.loadedBoards();
		const again = reads.splice(0);
		later(missingRecheckMs);
		await registry.loadedBoards();
		const second = reads.splice(0);

		expect(fresh).toEqual([]);
		expect(first).toEqual(["o1", "o2", "o3", "o4", "o5"]);
		expect(rest).toEqual(["o6", "o7", "o8"]);
		expect(again).toEqual([]);
		expect(second).toEqual(["o1", "o2", "o3", "o4", "o5"]);
	});

	it("still looks a resting owner's file up at once when a call names the owner", async () => {
		const { client, reads } = fakeGitHub({ o1: ["missing", "file"] });
		const registry = createBoardRegistry(client, new Map());

		await registry.boardFor("o1/api");
		await registry.loadedBoards();
		const board = await registry.boardFor("o1/api");

		expect(board?.owner).toBe("o1");
		expect(reads).toEqual(["o1", "o1"]);
	});

	it("names a resting owner from WORKBENCH_BOARD_OWNERS as a failure without reading its file again", async () => {
		vi.stubEnv("WORKBENCH_BOARD_OWNERS", "globex");
		const { client, reads } = fakeGitHub({});
		const registry = createBoardRegistry(client, new Map());

		const first = await registry.loadedBoards();
		const second = await registry.loadedBoards();

		for (const { failures } of [first, second]) {
			expect(failures).toEqual([{ owner: "globex", error: expect.any(Error) }]);
			expect(String(failures[0]?.error)).toContain("the file does not exist");
		}
		expect(reads).toEqual(["globex"]);
	});
});
