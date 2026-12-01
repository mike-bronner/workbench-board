import { repo, type Settings } from "../settings/schema.js";

export type BoardSettings = Settings["boards"][number];

export interface Board {
	readonly owner: string;
	readonly number: number;
	readonly config: BoardSettings;
	readonly settings: Settings;
	readonly source: string;
}

export interface ItemKey {
	readonly repo: string;
	readonly owner: string;
	readonly name: string;
	readonly number: number;
}

export class BoardError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BoardError";
	}
}

const itemKeyPattern = /^([^/#\s]+\/[^/#\s]+)#([1-9]\d{0,9})$/;

export function parseItemKey(key: string): ItemKey {
	const match = itemKeyPattern.exec(key);
	const number = Number(match?.[2]);
	if (
		match?.[1] === undefined ||
		!repo.safeParse(match[1]).success ||
		!Number.isSafeInteger(number)
	) {
		throw new BoardError("an item is named as owner/repo#number");
	}
	const [owner = "", name = ""] = match[1].split("/");
	return { repo: match[1], owner, name, number };
}

export function itemKey(repository: string, number: number): string {
	return `${repository}#${number}`;
}

export function boardLabel(board: Board): string {
	return `${board.owner}#${board.number}`;
}

export const same = (left: string, right: string) =>
	left.toLowerCase() === right.toLowerCase();

export function servesRepo(board: Board, repository: string): boolean {
	return board.config.repos.some((entry) => same(entry, repository));
}

export function isBoard(board: Board, owner: string, number: number): boolean {
	return same(board.owner, owner) && board.number === number;
}

export function stateOf(board: Board, column: string | null): string | null {
	if (column === null) return statesOf(board)[0] ?? null;
	const found = Object.entries(board.config.statuses).find(([, name]) =>
		same(name, column),
	);
	return found?.[0] ?? null;
}

const defaultPriorityField = "Priority";

export function fieldsOf(config: BoardSettings) {
	return {
		...config.fields,
		priority: config.fields?.priority ?? defaultPriorityField,
	};
}

export const priorityFieldOf = (board: Board) =>
	fieldsOf(board.config).priority;

export function claimIsFresh(board: Board, claimedAt: string | null): boolean {
	const age = Date.now() - Date.parse(claimedAt ?? "");
	return !(age > board.settings.claims.staleAfterMinutes * 60_000);
}

export function statesOf(board: Board): string[] {
	return Object.keys(board.config.statuses);
}

export function stateNamed(board: Board, name: string): string | null {
	return (
		statesOf(board).find((state) => same(state, name)) ?? stateOf(board, name)
	);
}

const roleOf = (settings: Settings, role: string) =>
	Object.hasOwn(settings.roles, role) ? settings.roles[role] : undefined;

const transitionsOf = (settings: Settings, role: string) =>
	roleOf(settings, role)?.transitions ?? [];

export function laneOf(settings: Settings, role: string): string[] {
	return [
		...new Set(
			roleOf(settings, role)?.lane ??
				transitionsOf(settings, role).map((transition) => transition.from),
		),
	];
}

export function movesFrom(
	settings: Settings,
	role: string,
	from: string,
): string[] {
	return transitionsOf(settings, role)
		.filter((transition) => transition.from === from)
		.map((transition) => transition.to);
}
