import { z } from "zod";
import { parsed } from "../board/items.js";
import { BoardError, servesRepo } from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { secretKinds } from "../settings/secrets.js";
import { openOnBoard } from "../tools/issues.js";
import { actingFor, type Chore, plural, reason } from "./chore.js";
import {
	type FlareErrorEntry,
	flareOrigin,
	openFlareErrorsPage,
	usableFlareToken,
} from "./flare-api.js";

export const maxFlareIssues = 10;
export const maxFlarePages = 5;
export const maxIssuePages = 10;
export const lookbackDays = 7;
export const maxNamedErrors = 20;
const issuePageSize = 100;
const day = 24 * 60 * 60_000;
const clockMargin = 60 * 60_000;

const markerPattern = /<!--\s*workbench-board:flare=(\d+)\/(\d+)\s*-->/g;

const issuesPage = z.array(
	z.object({
		body: z.string().nullable(),
		created_at: z.string(),
		pull_request: z.unknown().optional(),
	}),
);

const flareMarker = (project: string, id: number) =>
	`<!-- workbench-board:flare=${project}/${id} -->`;

const firstSeen = (entry: FlareErrorEntry) => Date.parse(entry.first_seen_at);

async function recentErrors(
	token: string,
	project: string,
	start: number,
): Promise<{ errors: FlareErrorEntry[]; cut: boolean }> {
	const errors: FlareErrorEntry[] = [];
	for (let page = 1; page <= maxFlarePages; page++) {
		const answer = await openFlareErrorsPage(token, project, page);
		const recent = answer.errors.filter((entry) => firstSeen(entry) >= start);
		errors.push(...recent);
		if (!answer.more || recent.length < answer.errors.length) {
			return { errors, cut: false };
		}
	}
	return { errors, cut: true };
}

async function markedErrors(
	github: GitHubApi,
	repository: string,
	since: number,
): Promise<{ marked: Set<string>; reachedFrom: number | null }> {
	const marked = new Set<string>();
	let reachedFrom = Number.POSITIVE_INFINITY;
	for (let page = 1; page <= maxIssuePages; page++) {
		const query = new URLSearchParams({
			state: "all",
			since: new Date(since).toISOString(),
			sort: "created",
			direction: "desc",
			per_page: String(issuePageSize),
			page: String(page),
		});
		const issues = parsed(
			issuesPage,
			await github.rest("GET", `/repos/${repository}/issues?${query}`),
			"issues",
		);
		for (const issue of issues) {
			reachedFrom = Math.min(reachedFrom, Date.parse(issue.created_at));
			if (issue.pull_request !== undefined) continue;
			for (const [, project, id] of (issue.body ?? "").matchAll(
				markerPattern,
			)) {
				marked.add(`${project}/${id}`);
			}
		}
		if (issues.length < issuePageSize) return { marked, reachedFrom: null };
	}
	return { marked, reachedFrom };
}

function inert(text: string): string {
	return text.replace(/workbench-board/gi, "workbench_board");
}

function shown(text: string, token: string, what: string): string {
	if (text.includes(token) || secretKinds(text).length > 0) {
		return `(the ${what} was withheld because it looked like it held a secret)`;
	}
	return inert(text);
}

const isoTime = (text: string) => new Date(text).toISOString();

function named(project: string, ids: number[]): string {
	const listed = ids.slice(0, maxNamedErrors).map((id) => `${project}/${id}`);
	const rest = ids.length - listed.length;
	return `${listed.join(", ")}${rest > 0 ? `, and ${rest} more not listed` : ""}`;
}

function pageBoundNote(oldest: FlareErrorEntry): string {
	return `this run did not read the errors past its ${maxFlarePages} Flare pages, so it cannot name them. Each run reads the newest pages again, so an open error past them, first seen before ${isoTime(oldest.first_seen_at)}, is read again only once newer errors close, and gets no issue if by then it was first seen more than ${lookbackDays} days ago`;
}

function fenced(text: string): string {
	const longest = Math.max(
		0,
		...[...text.matchAll(/`+/g)].map(([run]) => run.length),
	);
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${fence}text\n${text}\n${fence}`;
}

function occurrenceLink(entry: FlareErrorEntry): string | null {
	try {
		const url = new URL(entry.latest_occurrence_url_on_flare ?? "");
		return url.origin === flareOrigin ? url.href : null;
	} catch {
		return null;
	}
}

function issueFor(
	project: string,
	entry: FlareErrorEntry,
	link: string,
	token: string,
): { title: string; body: string } {
	const errorClass = shown(entry.exception_class, token, "class");
	const message = shown(entry.exception_message ?? "", token, "message");
	const headline = `${errorClass}: ${message}`.replace(/\s+/g, " ").trim();
	const title = headline.length > 200 ? `${headline.slice(0, 199)}…` : headline;
	const body = [
		`Flare reports a new error in project ${project}.`,
		fenced(`${errorClass}\n\n${message}`),
		[
			`- First seen: ${isoTime(entry.first_seen_at)}`,
			...(entry.last_seen_at === null
				? []
				: [`- Last seen: ${isoTime(entry.last_seen_at)}`]),
			...(entry.occurrence_count === null
				? []
				: [`- Occurrences: ${entry.occurrence_count}`]),
			`- Latest occurrence: ${link}`,
		].join("\n"),
		flareMarker(project, entry.id),
	].join("\n\n");
	return { title, body };
}

export const flareChore: Chore = async (run) => {
	const projects = Object.entries(run.settings.flare);
	if (projects.length === 0) {
		run.log("flare: the settings map no Flare project, so nothing was read");
		return true;
	}
	let token: string;
	try {
		token = usableFlareToken(run.flareToken);
	} catch (error) {
		run.log(`flare: ${reason(error)}, so no Flare project was read`);
		return false;
	}
	let ok = true;
	let opened = 0;
	let left = 0;
	for (const [project, repository] of projects) {
		const label = `flare: project ${project} for ${repository}`;
		try {
			const board = run.boards.find((entry) => servesRepo(entry, repository));
			if (board === undefined) {
				throw new BoardError(`no board serves ${repository}`);
			}
			const start = Date.now() - lookbackDays * day;
			const { errors, cut } = await recentErrors(token, project, start);
			const read = `read ${plural(errors.length, "open error")} first seen in the last ${lookbackDays} days${
				cut ? `, and stopped at ${maxFlarePages} Flare pages` : ""
			}`;
			if (errors.length === 0) {
				run.log(`${label}: ${read}`);
				continue;
			}
			const github = await actingFor(run, board);
			const { marked, reachedFrom } = await markedErrors(
				github,
				repository,
				start - day,
			);
			const checked = errors.filter(
				(entry) =>
					reachedFrom === null || firstSeen(entry) - clockMargin >= reachedFrom,
			);
			const fresh = checked
				.filter((entry) => !marked.has(`${project}/${entry.id}`))
				.reverse();
			const unchecked = errors
				.filter((entry) => !checked.includes(entry))
				.map((entry) => entry.id);
			run.log(
				`${label}: ${read}, ${plural(checked.length - fresh.length, "already has", "already have")} an issue${
					unchecked.length > 0
						? `, and left ${plural(unchecked.length, "error")} unchecked, because ${repository} has more issues and pull requests updated since then than the ${maxIssuePages * issuePageSize} one run reads`
						: ""
				}`,
			);
			const oldest = cut ? errors.at(-1) : undefined;
			if (oldest !== undefined) {
				run.log(`${label}: ${pageBoundNote(oldest)}`);
			}
			if (unchecked.length > 0) {
				run.log(
					`${label}: unchecked errors, as project/error id: ${named(project, unchecked)}`,
				);
			}
			const leftHere: number[] = [];
			for (const entry of fresh) {
				if (opened >= maxFlareIssues) {
					leftHere.push(entry.id);
					continue;
				}
				const link = occurrenceLink(entry);
				if (link === null) {
					run.log(
						`${label}: error ${entry.id} has no flareapp.io occurrence link, so no issue was opened`,
					);
					continue;
				}
				try {
					const issue = await openOnBoard(board, github, {
						role: run.role,
						repo: repository,
						...issueFor(project, entry, link, token),
					});
					opened++;
					if (!issue.board.added) ok = false;
					run.log(
						`${label}: opened ${issue.item} for error ${entry.id}, type ${issue.type}, ${
							issue.board.added
								? `added to ${issue.board.board}`
								: `not added to ${issue.board.board}: ${issue.board.error}`
						}`,
					);
				} catch (error) {
					ok = false;
					run.log(
						`${label}: no issue was opened for error ${entry.id}: ${reason(error)}`,
					);
				}
			}
			if (leftHere.length > 0) {
				left += leftHere.length;
				run.log(
					`${label}: errors left for the next run, as project/error id: ${named(project, leftHere)}`,
				);
			}
		} catch (error) {
			ok = false;
			run.log(`${label}: ${reason(error)}`);
		}
	}
	run.log(
		`flare: opened ${plural(opened, "issue")}${
			left > 0
				? `, and left ${plural(left, "error")} for the next run, which opens at most ${maxFlareIssues}`
				: ""
		}`,
	);
	return ok;
};
