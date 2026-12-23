import { type GitHubClient, remember } from "../github/client.js";
import { githubFileReader } from "../github/file-reader.js";
import { GitHubError } from "../github/http.js";
import {
	loadSettingsFromGitHub,
	refProblem,
	SettingsError,
	settingsSource,
} from "../settings/load.js";
import { login, repo, type Settings } from "../settings/schema.js";
import { safeMessage } from "../tools/respond.js";
import { type Board, BoardError, servesRepo } from "./model.js";

const ownersVariable = "WORKBENCH_BOARD_OWNERS";
const refsVariable = "WORKBENCH_BOARD_SETTINGS_REFS";
const settingsTokenVariable = "GITHUB_TOKEN";
export const missingRecheckMs = 60_000;
export const missingPerListing = 5;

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

interface Loaded {
	settings: Settings | null;
	source: string;
}

const entriesOf = (variable: string) =>
	(process.env[variable] ?? "").split(/[\s,]+/).filter((entry) => entry !== "");

function namedOwners(): string[] {
	const owners = entriesOf(ownersVariable);
	const problems = owners.flatMap((entry, index) =>
		login.safeParse(entry).success
			? []
			: [`entry ${index + 1}: expected a GitHub user or organization login`],
	);
	if (problems.length > 0) throw new SettingsError(ownersVariable, problems);
	return owners;
}

function namedRefs(): Map<string, string> {
	const refs = new Map<string, string>();
	const problems = entriesOf(refsVariable).flatMap((entry, index) => {
		const at = entry.indexOf("=");
		const owner = entry.slice(0, at).toLowerCase();
		const ref = entry.slice(at + 1);
		const problem =
			at < 0 || !login.safeParse(owner).success
				? "expected owner=ref, with a GitHub user or organization login"
				: (refProblem(ref) ??
					(refs.has(owner) ? "names an owner a second time" : undefined));
		if (problem !== undefined) return [`entry ${index + 1}: ${problem}`];
		refs.set(owner, ref);
		return [];
	});
	if (problems.length > 0) throw new SettingsError(refsVariable, problems);
	return refs;
}

function boardsIn({ settings, source }: Loaded): Board[] {
	if (settings === null) return [];
	return settings.boards.map((config) => ({
		owner: config.owner,
		number: config.project,
		config,
		settings,
		source,
	}));
}

export function createBoardRegistry(
	client: GitHubClient,
	settingsRefs?: Map<string, string>,
): BoardRegistry {
	const reader = githubFileReader(
		client.forToken("the settings reader", {
			mode: "token",
			env: settingsTokenVariable,
		}),
	);
	const loaded = new Map<string, Promise<Loaded>>();
	const missing = new Map<string, number>();
	const refs = Promise.resolve().then(() => settingsRefs ?? namedRefs());
	refs.catch(() => {});

	const load = (owner: string) => {
		const key = owner.toLowerCase();
		const made = remember(loaded, key, async () => {
			const ref = (await refs).get(key);
			const source = settingsSource(owner, ref);
			try {
				return {
					settings: await loadSettingsFromGitHub(owner, reader, ref),
					source,
				};
			} catch (error) {
				if (ref === undefined || error instanceof SettingsError) throw error;
				throw new GitHubError(
					`${source}: ${safeMessage(error)}`,
					error instanceof GitHubError ? error.status : undefined,
				);
			}
		});
		made.then(
			({ settings }) => {
				if (loaded.get(key) !== made) return;
				if (settings !== null) {
					missing.delete(key);
					return;
				}
				missing.set(key, Date.now());
				loaded.delete(key);
			},
			() => {
				if (missing.has(key)) missing.set(key, Date.now());
			},
		);
		return made;
	};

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
				boardsIn(await load(owner)).find((board) =>
					servesRepo(board, repository),
				) ?? null
			);
		},

		async ownerBoards(owner) {
			if (!login.safeParse(owner).success) {
				throw new BoardError("the owner is not a GitHub login");
			}
			return boardsIn(await load(owner));
		},

		async loadedBoards() {
			const required = new Set(
				(await named).map((owner) => owner.toLowerCase()),
			);
			const now = Date.now();
			const due = new Set(
				[...missing]
					.filter(
						([owner, at]) => !loaded.has(owner) && now - at >= missingRecheckMs,
					)
					.sort(([, first], [, second]) => first - second)
					.slice(0, missingPerListing)
					.map(([owner]) => owner),
			);
			const resting = (owner: string) =>
				missing.has(owner) && !loaded.has(owner) && !due.has(owner);
			const known = [...new Set([...required, ...loaded.keys(), ...due])];
			const owners = known.filter((owner) => !resting(owner));
			const failures: LoadFailure[] = known
				.filter((owner) => resting(owner) && required.has(owner))
				.map((owner) => ({
					owner,
					error: new SettingsError(settingsSource(owner), [
						"the file does not exist",
					]),
				}));
			const results = await Promise.allSettled(owners.map(load));
			const boards: Board[] = [];
			results.forEach((result, index) => {
				const owner = owners[index] ?? "";
				if (result.status === "rejected") {
					failures.push({ owner, error: result.reason });
				} else if (result.value.settings === null && required.has(owner)) {
					failures.push({
						owner,
						error: new SettingsError(result.value.source, [
							"the file does not exist",
						]),
					});
				} else {
					boards.push(...boardsIn(result.value));
				}
			});
			return { boards, failures };
		},
	};
}
