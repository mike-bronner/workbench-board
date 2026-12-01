import { createBoardRegistry } from "../board/registry.js";
import { createGitHubClient } from "../github/client.js";
import { settingsPath, settingsRepo } from "../settings/load.js";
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
		run = {
			boards,
			settings,
			role: triageRole(settings),
			client,
			flareToken: process.env["INPUT_FLARE-TOKEN"],
			log,
		};
	} catch (error) {
		log(`workbench-board: ${reason(error)}`);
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
