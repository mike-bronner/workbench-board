import { type GitHubClient, remember } from "../github/client.js";
import { githubFileReader } from "../github/file-reader.js";
import {
	loadSettingsFromGitHub,
	SettingsError,
	settingsPath,
	settingsRepo,
} from "../settings/load.js";
import { login, repo, type Settings } from "../settings/schema.js";
import { type Board, BoardError, servesRepo } from "./model.js";

const ownersVariable = "WORKBENCH_BOARD_OWNERS";
const settingsTokenVariable = "GITHUB_TOKEN";

export interface LoadFailure {
	owner: string;
	error: unknown;
}

export interface BoardRegistry {
	boardFor(repository: string): Promise<Board | null>;
	ownerBoards(owner: string): Promise<Board[]>;
	loadedBoards(): Promise<{ boards: Board[]; failures: LoadFailure[] }>;
}

export const noBoardLoaded = `no board is loaded yet. Pass an owner, or set ${ownersVariable} to the owners whose settings to load.`;

const sourceOf = (owner: string) => `${owner}/${settingsRepo}/${settingsPath}`;

function namedOwners(): string[] {
	const owners = (process.env[ownersVariable] ?? "")
		.split(/[\s,]+/)
		.filter((entry) => entry !== "");
	const problems = owners.flatMap((entry, index) =>
		login.safeParse(entry).success
			? []
			: [`entry ${index + 1}: expected a GitHub user or organization login`],
	);
	if (problems.length > 0) throw new SettingsError(ownersVariable, problems);
	return owners;
}

function boardsIn(owner: string, settings: Settings | null): Board[] {
	if (settings === null) return [];
	return settings.boards.map((config) => ({
		owner: config.owner,
		number: config.project,
		config,
		settings,
		source: sourceOf(owner),
	}));
}

export function createBoardRegistry(client: GitHubClient): BoardRegistry {
	const reader = githubFileReader(
		client.forToken("the settings reader", {
			mode: "token",
			env: settingsTokenVariable,
		}),
	);
	const loaded = new Map<string, Promise<Settings | null>>();

	const load = (owner: string) =>
		remember(loaded, owner.toLowerCase(), () =>
			loadSettingsFromGitHub(owner, reader),
		);

	const named = Promise.resolve().then(() => {
		const owners = namedOwners();
		for (const owner of owners) void load(owner);
		return owners;
	});
	named.catch(() => {});

	return {
		async boardFor(repository) {
			if (!repo.safeParse(repository).success) {
				throw new BoardError("the repository is not owner/name");
			}
			const owner = repository.split("/")[0] ?? "";
			return (
				boardsIn(owner, await load(owner)).find((board) =>
					servesRepo(board, repository),
				) ?? null
			);
		},

		async ownerBoards(owner) {
			if (!login.safeParse(owner).success) {
				throw new BoardError("the owner is not a GitHub login");
			}
			return boardsIn(owner, await load(owner));
		},

		async loadedBoards() {
			const required = new Set(
				(await named).map((owner) => owner.toLowerCase()),
			);
			const owners = [...new Set([...required, ...loaded.keys()])];
			const results = await Promise.allSettled(owners.map(load));
			const boards: Board[] = [];
			const failures: LoadFailure[] = [];
			results.forEach((result, index) => {
				const owner = owners[index] ?? "";
				if (result.status === "rejected") {
					failures.push({ owner, error: result.reason });
				} else if (result.value === null && required.has(owner)) {
					failures.push({
						owner,
						error: new SettingsError(sourceOf(owner), [
							"the file does not exist",
						]),
					});
				} else {
					boards.push(...boardsIn(owner, result.value));
				}
			});
			return { boards, failures };
		},
	};
}
