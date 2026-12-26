import { type Board, same } from "../board/model.js";
import { createBoardRegistry } from "../board/registry.js";
import { createGitHubClient } from "../github/client.js";
import { SettingsError, settingsPath, settingsRepo } from "../settings/load.js";
import { repo } from "../settings/schema.js";
import { boardChore } from "./board.js";
import { type Chore, reason, triageRole } from "./chore.js";
import { claimsChore } from "./claims.js";
import { flareChore } from "./flare.js";

const chores: Record<string, Chore> = {
	flare: flareChore,
	board: boardChore,
	claims: claimsChore,
};

const input = (name: string) => process.env[`INPUT_${name}`]?.trim() ?? "";

function log(line: string): void {
	process.stdout.write(`${line}\n`);
}

function limitedTo(boards: Board[], repository: string): Board[] {
	return boards.flatMap((board) => {
		const repos = board.config.repos.filter((entry) => same(entry, repository));
		return repos.length === 0
			? []
			: [{ ...board, config: { ...board.config, repos } }];
	});
}

export async function runAction(): Promise<number> {
	const owner = input("OWNER");
	if (owner === "") {
		log("workbench-board: the owner input is not set");
		return 1;
	}
	const named = input("CHORES")
		.split(/[\s,]+/)
		.filter((entry) => entry !== "");
	const selected = named.length === 0 ? Object.keys(chores) : named;
	const unknown = selected.filter((entry) => !Object.hasOwn(chores, entry));
	if (unknown.length > 0) {
		log(
			`workbench-board: no chore is named ${unknown.join(", ")}. The chores are ${Object.keys(chores).join(", ")}.`,
		);
		return 1;
	}

	const repository = input("REPOSITORY");
	if (repository !== "") {
		if (!repo.safeParse(repository).success) {
			log(
				"workbench-board: the repository input is not a repository as owner/name. Set it to the repository the run is for, from the github.repository context.",
			);
			return 1;
		}
		const unlimited = [...new Set(selected)].filter(
			(entry) => entry !== "board",
		);
		if (unlimited.length > 0) {
			log(
				`workbench-board: the repository input limits only the board chore, and the chores input also names ${unlimited.join(", ")}. Set chores to board, or remove the repository input.`,
			);
			return 1;
		}
	}

	const ref = input("SETTINGS-REF");
	const client = createGitHubClient();
	let run: Parameters<Chore>[0];
	try {
		const boards = await createBoardRegistry(
			client,
			new Map(ref === "" ? [] : [[owner.toLowerCase(), ref]]),
		).ownerBoards(owner);
		const first = boards[0];
		if (first === undefined) {
			log(
				`workbench-board: ${owner} has no ${settingsPath} in its ${settingsRepo} repository`,
			);
			return 1;
		}
		const { settings } = first;
		if (ref !== "")
			log(`workbench-board: read the settings from ${first.source}`);
		const served = repository === "" ? boards : limitedTo(boards, repository);
		if (served.length === 0) {
			log(
				`workbench-board: no board in the settings of ${owner} serves the repository input. Set it to a repository a board serves, or add that repository to the repos of a board.`,
			);
			return 1;
		}
		run = {
			boards: served,
			settings,
			role: triageRole(settings),
			client,
			flareToken: process.env["INPUT_FLARE-TOKEN"],
			log,
		};
	} catch (error) {
		log(
			`workbench-board: ${
				repository !== "" && error instanceof SettingsError
					? "the settings are not valid. A run with the repository input leaves out the problems, because they can name other repositories. A run without it, such as the scheduled chores run, prints them."
					: reason(error)
			}`,
		);
		return 1;
	}

	let ok = true;
	for (const name of new Set(selected)) {
		try {
			if (!(await chores[name]?.(run))) ok = false;
		} catch (error) {
			ok = false;
			log(`${name}: ${reason(error)}`);
		}
	}
	return ok ? 0 : 1;
}
