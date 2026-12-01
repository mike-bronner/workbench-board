import { type Board, BoardError } from "../board/model.js";
import type { GitHubApi, GitHubClient } from "../github/client.js";
import type { Settings } from "../settings/schema.js";
import { safeMessage } from "../tools/respond.js";
import { FlareError } from "./flare-api.js";

export interface ChoreRun {
	boards: Board[];
	settings: Settings;
	role: string;
	client: GitHubClient;
	flareToken: string | undefined;
	log(line: string): void;
}

export type Chore = (run: ChoreRun) => Promise<boolean>;

export function triageRole(settings: Settings): string {
	const found = Object.entries(settings.roles).find(
		([, role]) => role.kind === "triage",
	);
	if (found === undefined) {
		throw new BoardError(
			"the settings name no role of kind triage, which the chores act as",
		);
	}
	return found[0];
}

export function actingFor(run: ChoreRun, board: Board): Promise<GitHubApi> {
	return run.client.forRole(run.settings, run.role, board.owner);
}

export function reason(error: unknown): string {
	return error instanceof FlareError ? error.message : safeMessage(error);
}

export const plural = (count: number, one: string, many = `${one}s`) =>
	`${count} ${count === 1 ? one : many}`;
