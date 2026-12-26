import { parse } from "yaml";
import { z } from "zod";
import { maxBoardAdds } from "../action/board.js";
import { triageRole } from "../action/chore.js";
import { parsed } from "../board/items.js";
import { BoardError } from "../board/model.js";
import type { GitHubApi } from "../github/client.js";
import { githubFileReader } from "../github/file-reader.js";
import { GitHubError } from "../github/http.js";
import { loadSettingsFromGitHub, settingsPath, settingsRepo } from "./load.js";
import { fileBranch, refPath, unlessMissing } from "./pull-request.js";
import type { Settings } from "./schema.js";
import { secretKinds } from "./secrets.js";

const choresBranch = "workbench-board/chores";
const workflowPath = ".github/workflows/board-chores.yml";
const workflowFile = "board-chores.yml";
const actionRepo = "mike-bronner/workbench-board";
const tool = "open_chores_pr";
const titles = {
	add: "Add the board chores workflow",
	replace: "Replace the board chores workflow",
};

const fullSha = /^[0-9a-f]{40}$/i;
const shortSha = /^[0-9a-f]{4,39}$/i;
export const releaseTag =
	/^(?:v\d+(?:\.\d+)*|\d+(?:\.\d+)+)(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$/;
const shownRef = /^[\w./-]{1,100}$/;

const refAdvice =
	"Pass a release tag of workbench-board, such as v1.2.0, or the full 40-character commit SHA, as the onboarding prompt names it.";

export function pinnedRef(ref: string | undefined): string {
	if (ref === undefined || ref.trim() === "") {
		throw new BoardError(
			`pass ref, the version of workbench-board that the workflow runs. ${refAdvice}`,
		);
	}
	if (fullSha.test(ref)) return ref.toLowerCase();
	if (ref.length <= 100 && releaseTag.test(ref)) return ref;
	const named =
		shownRef.test(ref) && secretKinds(ref).length === 0
			? `ref ${JSON.stringify(ref)}`
			: "ref";
	if (shortSha.test(ref)) {
		throw new BoardError(
			`${named} looks like a short commit SHA, which can come to match another commit. ${refAdvice}`,
		);
	}
	throw new BoardError(
		`${named} is not a release tag or a full commit SHA. A branch, such as main, moves, so the workflow would run code that nobody chose. ${refAdvice}`,
	);
}

const actionRepoAnswer = z.object({ default_branch: z.string().min(1) });
const historyAnswer = z.object({ ahead_by: z.int() });

export async function verifyRef(github: GitHubApi, ref: string) {
	if (!fullSha.test(ref)) {
		const tag = await unlessMissing(() =>
			github.rest("GET", `/repos/${actionRepo}/git/ref/tags/${refPath(ref)}`),
		);
		if (tag === null) {
			throw new BoardError(
				`ref ${JSON.stringify(ref)} is no tag of ${actionRepo}, so no pull request was opened. A branch with a version-like name is not a tag. ${refAdvice}`,
			);
		}
		return;
	}
	const main = parsed(
		actionRepoAnswer,
		await github.rest("GET", `/repos/${actionRepo}`),
		"repository",
	).default_branch;
	const compared = await unlessMissing(
		() =>
			github.rest(
				"GET",
				`/repos/${actionRepo}/compare/${refPath(main)}...${ref}`,
			),
		[404, 422],
	);
	if (
		compared === null ||
		parsed(historyAnswer, compared, "comparison").ahead_by !== 0
	) {
		throw new BoardError(
			`ref ${JSON.stringify(ref)} is no commit in the history of ${main} of ${actionRepo}, so no pull request was opened. GitHub also answers for a commit that exists only in a fork, and the workflow would run that code with the triage identity's secret. ${refAdvice}`,
		);
	}
}

const flareSecret = "FLARE_TOKEN";

const expression = (value: string) => `\${{ ${value} }}`;

const yamlWords = /^(?:y|yes|n|no|on|off|true|false|null)$/i;

const scalar = (value: string) =>
	typeof parse(value) === "string" && !yamlWords.test(value)
		? value
		: JSON.stringify(value);

interface Secret {
	name: string;
	required: boolean;
	purpose: string;
}

const sameName = (left: string, right: string) =>
	left.toLowerCase() === right.toLowerCase();

const rename = `Change that environment variable name in ${settingsPath}, merge the change, then run ${tool} again.`;

function secretsOf(settings: Settings): { role: string; secrets: Secret[] } {
	const role = triageRole(settings);
	const { identity, fallback } = settings.roles[role] ?? {};
	const primary =
		identity === undefined ? undefined : settings.identities[identity];
	if (identity === undefined || primary === undefined) {
		throw new BoardError(`the triage role ${role} names no identity`);
	}
	const secrets: Secret[] = [
		primary.mode === "app"
			? {
					name: primary.privateKey.env,
					required: true,
					purpose: `the private key of the App identity ${identity}, which the triage role ${role} acts as. Every run needs it`,
				}
			: {
					name: primary.env,
					required: true,
					purpose: `the token of the token identity ${identity}, which the triage role ${role} acts as. Every run needs it`,
				},
	];
	const backup =
		fallback === undefined ? undefined : settings.identities[fallback];
	const userBoard = settings.boards.some((board) => board.ownerType === "user");
	if (backup?.mode === "token") {
		const [first] = secrets as [Secret];
		if (sameName(backup.env, first.name)) {
			throw new BoardError(
				`the triage role ${role} reads the secret of ${identity} and of its fallback ${fallback} from ${first.name}, and GitHub treats secret names in any letter case as one secret, so one secret would have to hold both an App key and a token. Give the fallback its own environment variable name in ${settingsPath}, merge the change, then run ${tool} again.`,
			);
		}
		secrets.push(
			userBoard
				? {
						name: backup.env,
						required: true,
						purpose: `the token of the token identity ${fallback}. ${role} acts as it on every user-owned board, and the settings hold one, so every run needs it`,
					}
				: {
						name: backup.env,
						required: false,
						purpose: `the token of the token identity ${fallback}. ${role} acts as it only on a board whose owner has no installation of the App ${identity}. Set it only when a board is such a case`,
					},
		);
	}
	for (const { name } of secrets) {
		if (/^github_/i.test(name)) {
			throw new BoardError(
				`the settings read a secret of the triage role ${role} from ${name}, and GitHub allows no Actions secret whose name starts with GITHUB_. ${rename}`,
			);
		}
		if (Object.keys(settings.flare).length > 0 && sameName(name, flareSecret)) {
			throw new BoardError(
				`the settings read a secret of the triage role ${role} from ${name}, and the workflow passes the secret ${flareSecret} to Flare, because the settings map a Flare project. GitHub treats secret names in any letter case as one secret, so a GitHub credential would go to Flare. ${rename}`,
			);
		}
	}
	return { role, secrets };
}

export function choresWorkflow(owner: string, ref: string, settings: Settings) {
	const { role, secrets: identitySecrets } = secretsOf(settings);
	const flare = Object.keys(settings.flare).length > 0;
	const secrets = [
		...identitySecrets,
		...(flare
			? [
					{
						name: flareSecret,
						required: true,
						purpose:
							"a Flare personal access token with the read scope. Every run needs it, because the settings map a Flare project",
					},
				]
			: []),
	];
	const text = [
		"name: Board chores",
		"",
		"on:",
		"  schedule:",
		'    - cron: "7,22,37,52 * * * *"',
		"  workflow_dispatch:",
		"",
		"permissions:",
		"  contents: read",
		"",
		"jobs:",
		"  chores:",
		"    runs-on: ubuntu-latest",
		"    steps:",
		`      - uses: ${actionRepo}@${pinnedRef(ref)}`,
		"        with:",
		`          owner: ${scalar(owner)}`,
		...(flare
			? [`          flare-token: ${expression(`secrets.${flareSecret}`)}`]
			: []),
		"        env:",
		`          GITHUB_TOKEN: ${expression("github.token")}`,
		...identitySecrets.map(
			({ name }) => `          ${name}: ${expression(`secrets.${name}`)}`,
		),
		"",
	].join("\n");
	return { text, role, secrets };
}

const listed = (names: string[]) =>
	names.length <= 1
		? (names[0] ?? "")
		: `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function secretCheck(owner: string, secrets: Secret[]) {
	const required = secrets.filter((secret) => secret.required);
	const optional = secrets.filter((secret) => !secret.required);
	return [
		`Check that gh secret list --repo ${owner}/${settingsRepo} lists ${listed(required.map(({ name }) => name))}.`,
		...optional.map(
			({ name }) =>
				`${name} is needed only on a board whose owner has no installation of the triage role's App, so ask the person to set it only then.`,
		),
	].join(" ");
}

function versionLine(ref: string) {
	return fullSha.test(ref)
		? `- It runs workbench-board at the commit \`${ref}\`. A newer version runs only after someone changes that line.`
		: `- It runs workbench-board at the tag \`${ref}\`. When that tag moves to a newer version, as a major tag such as \`v1\` does, the next run uses that version without a change here. Otherwise a newer version runs only after someone changes that line.`;
}

function boardLines(settings: Settings) {
	return settings.boards.map((board) => {
		const first = Object.values(board.statuses)[0];
		return `- It adds the open issues of ${board.repos.join(", ")} to the board ${board.owner}#${board.project} when they are not on it yet, in the column "${first}".`;
	});
}

function warningOf(settings: Settings) {
	const repos = settings.boards.flatMap((board) => board.repos);
	return `Each run adds the open issues of ${repos.join(", ")} that are not on their board yet to that board, in its first state, up to ${maxBoardAdds} issues a run. The first runs can add many older open issues.`;
}

function describe(
	owner: string,
	ref: string,
	settings: Settings,
	built: ReturnType<typeof choresWorkflow>,
	replaced: string | null,
) {
	const required = built.secrets.filter((secret) => secret.required);
	const one = required.length === 1;
	return [
		`This pull request ${replaced === null ? "adds" : "replaces"} \`${workflowPath}\`, a GitHub Actions workflow that runs the workbench-board chores for the boards of ${owner}.`,
		...(replaced === null
			? []
			: [
					"",
					`A different file already exists on ${replaced}. This pull request replaces all of it.`,
				]),
		"",
		"What the workflow does:",
		"",
		"- It runs four times an hour, at 7, 22, 37 and 52 minutes past the hour, when GitHub's scheduler is less busy. GitHub can start a scheduled run late, or skip it. Anyone with write access can also start a run by hand.",
		versionLine(ref),
		`- It acts as ${built.role}, the triage role of the settings file \`${settingsPath}\`.`,
		...boardLines(settings),
		`- Each run adds at most ${maxBoardAdds} issues to the boards. So the first runs can add many older open issues, until every open issue is on its board.`,
		...(Object.keys(settings.flare).length > 0
			? [
					`- It opens an issue for each new error of the Flare projects that the settings map: ${Object.entries(
						settings.flare,
					)
						.map(([project, repo]) => `${project} to ${repo}`)
						.join(", ")}.`,
				]
			: []),
		`- It clears board claims older than ${settings.claims.staleAfterMinutes} minutes.`,
		"",
		"Before you merge:",
		"",
		...built.secrets.map(
			({ name, purpose }) =>
				`- The Actions secret \`${name}\` holds ${purpose}.`,
		),
		"",
		`Check that \`gh secret list --repo ${owner}/${settingsRepo}\` lists ${listed(required.map(({ name }) => `\`${name}\``))}. Without ${one ? "it" : "them"}, every run fails. This pull request holds no secret.`,
		"",
		`After you merge, start the first run by hand: \`gh workflow run ${workflowFile} --repo ${owner}/${settingsRepo}\`, or Run workflow on the Actions tab.`,
	].join("\n");
}

const withheld = "(a line withheld because it looks like it holds a secret)";
const maxShownLines = 20;

const pinnedAction = /^(\s*-?\s*uses:\s*[\w.-]+\/[\w./-]+)@[0-9a-f]{40}(\s*)$/i;

const shownLine = (line: string) =>
	secretKinds(line.replace(pinnedAction, "$1$2")).length > 0 ? withheld : line;

function onlyIn(lines: string[], other: string[], show = shownLine) {
	const seen = new Set(other);
	const kept = lines.filter((line) => line.trim() !== "" && !seen.has(line));
	return {
		lines: kept.slice(0, maxShownLines).map(show),
		more: Math.max(0, kept.length - maxShownLines),
	};
}

function linesOf(text: string) {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

function otherDifferences(current: string, wanted: string) {
	const blank = (lines: string[]) =>
		JSON.stringify(lines.filter((line) => line.trim() === ""));
	const filled = (lines: string[]) =>
		JSON.stringify(lines.filter((line) => line.trim() !== ""));
	const [left, right] = [linesOf(current), linesOf(wanted)];
	const found = [
		...(current.includes("\r") !== wanted.includes("\r")
			? ["line endings"]
			: []),
		...(current.replace(/\r\n/g, "\n").endsWith("\n") !==
		wanted.replace(/\r\n/g, "\n").endsWith("\n")
			? ["the final newline"]
			: []),
		...(blank(left) !== blank(right) ? ["blank lines"] : []),
		...(filled(left) !== filled(right)
			? ["the order or repetition of lines"]
			: []),
	];
	return `The files hold the same lines, and differ in ${found.length === 0 ? "characters that no line shows" : listed(found)}.`;
}

export function differences(current: string, wanted: string) {
	const left = current.split(/\r?\n/);
	const right = wanted.split(/\r?\n/);
	const only_in_existing = onlyIn(left, right);
	const only_in_generated = onlyIn(right, left, (line) => line);
	return {
		only_in_existing,
		only_in_generated,
		...(only_in_existing.lines.length === 0 &&
		only_in_generated.lines.length === 0
			? { other: otherDifferences(current, wanted) }
			: {}),
	};
}

const refAnswer = z.object({ object: z.object({ sha: z.string().min(1) }) });
const compareAnswer = z.object({
	ahead_by: z.int(),
	behind_by: z.int(),
	commits: z.array(z.object({ commit: z.object({ message: z.string() }) })),
	files: z.array(z.object({ filename: z.string() })).optional(),
});

const plural = (count: number, one: string) =>
	`${count} ${one}${count === 1 ? "" : "s"}`;

type BranchState = "created" | "moved" | "reused";

const movedNote = `Before the write, the branch ${choresBranch} held no commit of its own and lacked commits of the default branch, so it was moved forward to the default branch, without force and without losing a commit.`;

class WriteRefusal extends BoardError {}

async function prepareBranch(
	github: GitHubApi,
	owner: string,
	base: string,
	main: string,
	head: string,
): Promise<BranchState> {
	const refUrl = `${base}/git/refs/heads/${refPath(choresBranch)}`;
	const existing = await unlessMissing(() =>
		github.rest("GET", `${base}/git/ref/heads/${refPath(choresBranch)}`),
	);
	if (existing === null) {
		await github.rest("POST", `${base}/git/refs`, {
			ref: `refs/heads/${choresBranch}`,
			sha: head,
		});
		return "created";
	}
	parsed(refAnswer, existing, "branch");
	const compared = parsed(
		compareAnswer,
		await github.rest(
			"GET",
			`${base}/compare/${[main, choresBranch].map(refPath).join("...")}`,
		),
		"comparison",
	);
	const { ahead_by: ahead, behind_by: behind, commits, files = [] } = compared;
	if (ahead === 0) {
		if (behind > 0) {
			await github.rest("PATCH", refUrl, { sha: head, force: false });
			return "moved";
		}
		return "reused";
	}
	const ownWrite =
		behind === 0 &&
		commits.length === ahead &&
		commits.every(({ commit }) =>
			Object.values(titles).includes(commit.message.trim()),
		) &&
		files.length > 0 &&
		files.every(({ filename }) => filename === workflowPath);
	if (ownWrite) return "reused";
	throw new BoardError(
		[
			`The branch ${choresBranch} in ${owner}/${settingsRepo} holds ${plural(ahead, "commit")} that ${main} lacks${behind > 0 ? `, and lacks ${plural(behind, "commit")} of ${main}` : ""}, such as from an earlier pull request that was merged or closed.`,
			`A pull request from it would carry those changes or conflict with ${main}, so none was opened.`,
			"This tool never deletes a branch it did not create, because the branch can hold a person's work.",
			`Show the person the branch. When nothing on it is needed, they delete it, or ask you to, with gh api -X DELETE repos/${owner}/${settingsRepo}/git/refs/heads/${choresBranch}. Then run ${tool} again.`,
		].join(" "),
	);
}

function scopeRefusal(
	github: GitHubApi,
	owner: string,
	base: string,
	push: boolean | null,
	branch: () => BranchState,
) {
	return async (error: GitHubError) => {
		if (error.status !== 403 && error.status !== 404) return undefined;
		let left =
			branch() === "moved"
				? `${movedNote} It stays without the file, and the next run reuses it.`
				: `The branch ${choresBranch} was there before this run and was left as it was. The next run reuses it.`;
		if (branch() === "created") {
			const removed = await github
				.rest("DELETE", `${base}/git/refs/heads/${refPath(choresBranch)}`)
				.then(
					() => true,
					() => false,
				);
			left = removed
				? `The branch ${choresBranch} that this run created was deleted again.`
				: `The branch ${choresBranch} that this run created could not be deleted. It stays without the file, and the next run reuses it.`;
		}
		return new WriteRefusal(
			[
				`GitHub refused to write ${workflowPath} in ${owner}/${settingsRepo} with ${error.status}, so no pull request was opened.`,
				...(push === true
					? [
							`GitHub reports that ${github.identity} can push to ${owner}/${settingsRepo}, so the likely cause is a token of the gh login without the workflow scope, which every change to a workflow file needs.`,
							"An archived repository, an organization's single sign-on that the token has not passed, and a fine-grained token without workflow write give the same answer.",
							"Run gh auth refresh -s workflow, check that gh auth status lists the workflow scope, and run open_chores_pr again.",
						]
					: [
							"GitHub answers this way when the token of the gh login lacks the workflow scope, which every change to a workflow file needs.",
							"Run gh auth refresh -s workflow, check that gh auth status lists the workflow scope, and run open_chores_pr again.",
							`When the scope is there, check that ${github.identity} can push to ${owner}/${settingsRepo}.`,
						]),
				`GitHub's message: ${error.message}.`,
				left,
			].join(" "),
		);
	};
}

export async function openChoresPullRequest(
	github: GitHubApi,
	owner: string,
	ref: string | undefined,
	replace: boolean,
) {
	const pinned = pinnedRef(ref);
	await verifyRef(github, pinned);
	const repository = await fileBranch(
		github,
		owner,
		workflowPath,
		choresBranch,
		tool,
		"chores",
	);
	const { base, main, push } = repository;
	const head = await repository.headSha();
	const settings = await loadSettingsFromGitHub(
		owner,
		githubFileReader(github),
	);
	if (settings === null) {
		throw new BoardError(
			`${main} of ${owner}/${settingsRepo} holds no settings file ${settingsPath}, so no pull request was opened. The workflow is built from the merged settings. Open the settings pull request with open_settings_pr, wait until the person merges it, then run ${tool} again.`,
		);
	}
	const built = choresWorkflow(owner, pinned, settings);
	const check = secretCheck(owner, built.secrets);
	const facts = {
		secrets: built.secrets,
		warning: warningOf(settings),
		file: built.text,
	};
	const next = `${check} Give the person the pull request's url, and wait until they merge it. Then call check_chores, which says whether the workflow is on and whether a run is still needed.`;

	const alreadyOpen = async (
		pull_request: NonNullable<Awaited<ReturnType<typeof repository.openPull>>>,
	) => {
		const onBranch = await repository.readFile(choresBranch);
		const matches = onBranch?.text === built.text;
		return {
			created: false,
			pull_request,
			branch: choresBranch,
			file_matches: matches,
			...(matches || onBranch === null
				? {}
				: { differences: differences(onBranch.text, built.text) }),
			...facts,
			message: matches
				? `a pull request from ${choresBranch} is already open, so no second one was opened`
				: `a pull request from ${choresBranch} is already open, so no second one was opened. Its ${workflowPath} ${onBranch === null ? "is missing" : "differs from the generated file"}, so show the person ${onBranch === null ? "the pull request" : "the differences"} before they merge it`,
			next,
		};
	};

	const existing = await repository.openPull();
	if (existing !== null) return alreadyOpen(existing);

	const current = await repository.readFile(main);
	if (current?.text === built.text) {
		return {
			created: false,
			pull_request: null,
			branch: null,
			...facts,
			message: `${main} already holds this workflow file, so there is nothing to do`,
			next: `${check} Then call check_chores, which says whether the workflow is on and whether a run is still needed.`,
		};
	}
	if (current !== null && !replace) {
		return {
			created: false,
			pull_request: null,
			branch: null,
			differences: differences(current.text, built.text),
			...facts,
			message: `${main} already holds a different ${workflowPath}, so it was left alone and no pull request was opened`,
			next: `Show the person the differences. Replacing the file is their decision. When they want it replaced, run ${tool} again with replace: true. When they keep their file, check that it reads the secrets above. ${check} Then call check_chores, which says whether the workflow is on and whether a run is still needed.`,
		};
	}

	if (push === false) {
		throw new BoardError(
			`GitHub reports that ${github.identity} cannot push to ${owner}/${settingsRepo}, so nothing was written and no pull request was opened. Every change to a workflow file needs push access, so a refreshed workflow scope does not help. Ask an admin of ${owner} for write access to ${owner}/${settingsRepo}, or pass in login a gh login that has it. Then run ${tool} again.`,
		);
	}
	const branch = await prepareBranch(github, owner, base, main, head);
	const moved = branch === "moved";
	const withMove = <T extends { message: string }>(answer: T) =>
		moved
			? {
					...answer,
					branch_moved: true,
					message: `${answer.message}. ${movedNote}`,
				}
			: answer;
	let opened: Awaited<ReturnType<typeof repository.open>>;
	try {
		opened = await repository.open({
			text: built.text,
			title: current === null ? titles.add : titles.replace,
			body: describe(
				owner,
				pinned,
				settings,
				built,
				current === null ? null : main,
			),
			branchReady: true,
			refusedWrite: scopeRefusal(github, owner, base, push, () => branch),
		});
	} catch (error) {
		if (
			branch !== "reused" &&
			!(error instanceof WriteRefusal) &&
			(error instanceof GitHubError || error instanceof BoardError)
		) {
			throw new BoardError(
				`${error.message} ${moved ? `${movedNote} The next run reuses it.` : `The branch ${choresBranch} that this run created stays, and the next run reuses it.`}`,
			);
		}
		throw error;
	}
	if (!opened.created) return withMove(await alreadyOpen(opened.pull_request));
	return withMove({
		created: true,
		replaces: current !== null,
		pull_request: opened.pull_request,
		branch: choresBranch,
		...facts,
		message:
			current === null
				? `opened a pull request that adds ${workflowPath} to ${owner}/${settingsRepo}`
				: `opened a pull request that replaces ${workflowPath} in ${owner}/${settingsRepo}`,
		next,
	});
}

const fileAnswer = z.object({
	sha: z.string().min(1),
	encoding: z.literal("base64"),
	content: z.string(),
});
const workflowAnswer = z.object({ state: z.string().regex(/^[a-z_]{1,40}$/) });
const runAnswer = z.object({
	id: z.int().positive(),
	html_url: z.string(),
	event: z.string(),
	head_sha: z.string().regex(/^[0-9a-f]{40}$/i),
	created_at: z.string(),
	conclusion: z
		.string()
		.regex(/^[a-z_]{1,40}$/)
		.nullable(),
});
const runsAnswer = z.object({ workflow_runs: z.array(runAnswer) });

const completedRead = 20;
const cancelledLimit = 3;

const turnedOff: Record<string, string> = {
	disabled_manually: "Someone turned the workflow off.",
	disabled_inactivity:
		"GitHub turned the workflow off, because the repository had no activity for a time.",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const actionStep = (value: unknown) => {
	const jobs = isRecord(value) && isRecord(value.jobs) ? value.jobs : {};
	return Object.values(jobs)
		.flatMap((job) =>
			isRecord(job) && Array.isArray(job.steps) ? job.steps : [],
		)
		.find(
			(step): step is Record<string, unknown> =>
				isRecord(step) &&
				typeof step.uses === "string" &&
				step.uses.startsWith(`${actionRepo}@`),
		);
};

const normalized = (value: unknown) =>
	String(value)
		.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_match, inner) => expression(inner))
		.trim();

const dispatchable = (on: unknown) =>
	on === "workflow_dispatch" ||
	(Array.isArray(on) && on.includes("workflow_dispatch")) ||
	(isRecord(on) && Object.hasOwn(on, "workflow_dispatch"));

export function workflowFit(text: string, owner: string, settings: Settings) {
	let current: unknown;
	try {
		current = parse(text);
	} catch {
		return { ref: null, problems: ["the file is not valid YAML"] };
	}
	const step = actionStep(current);
	if (step === undefined) {
		return { ref: null, problems: [`no step of the file uses ${actionRepo}`] };
	}
	const named = String(step.uses).slice(actionRepo.length + 1);
	let ref: string;
	try {
		ref = pinnedRef(named);
	} catch {
		return {
			ref: null,
			problems: [
				`the step that uses ${actionRepo} pins no release tag or full commit SHA`,
			],
		};
	}
	const wanted = actionStep(parse(choresWorkflow(owner, ref, settings).text));
	const problems: string[] = [];
	if (!isRecord(current) || !dispatchable(current.on)) {
		problems.push(
			"the file cannot be started by hand, because it has no workflow_dispatch",
		);
	}
	for (const part of ["with", "env"] as const) {
		const expected = isRecord(wanted?.[part]) ? wanted[part] : {};
		const actual = isRecord(step[part]) ? step[part] : {};
		for (const [key, value] of Object.entries(expected)) {
			if (normalized(actual[key]) !== normalized(value)) {
				problems.push(
					`the step does not set ${part}.${key} to ${String(value)}`,
				);
			}
		}
	}
	return { ref, problems };
}

export async function checkChores(github: GitHubApi, owner: string) {
	const base = `/repos/${encodeURIComponent(owner)}/${settingsRepo}`;
	const repository = await unlessMissing(() => github.rest("GET", base));
	if (repository === null) {
		throw new BoardError(
			`GitHub finds no ${settingsRepo} repository of ${owner} that ${github.identity} can read, so the chores workflow was not checked`,
		);
	}
	const main = parsed(
		actionRepoAnswer,
		repository,
		"repository",
	).default_branch;
	const repo = `${owner}/${settingsRepo}`;
	const run = `gh workflow run ${workflowFile} --repo ${repo}`;
	const fileAt = async (ref: string) => {
		const answer = await unlessMissing(() =>
			github.rest(
				"GET",
				`${base}/contents/${workflowPath}?${new URLSearchParams({ ref })}`,
			),
		);
		if (answer === null) return null;
		const file = parsed(fileAnswer, answer, "workflow file");
		return {
			sha: file.sha,
			text: Buffer.from(file.content, "base64").toString("utf8"),
		};
	};
	const current = await fileAt(main);
	const facts = { owner, repository: repo, path: workflowPath };
	if (current === null) {
		return {
			...facts,
			workflow_file: false,
			pinned_ref: null,
			file_problems: [],
			state: null,
			last_run: null,
			cancelled_runs: 0,
			last_success: null,
			ready: false,
			next: `${main} of ${repo} holds no ${workflowPath}. Open it with ${tool}.`,
		};
	}
	const settings = await loadSettingsFromGitHub(
		owner,
		githubFileReader(github),
	);
	const fit =
		settings === null
			? {
					ref: null,
					problems: [
						`${main} of ${repo} holds no settings file ${settingsPath}, so the file cannot be compared with the settings`,
					],
				}
			: workflowFit(current.text, owner, settings);
	const workflowUrl = `${base}/actions/workflows/${workflowFile}`;
	const workflow = await unlessMissing(() => github.rest("GET", workflowUrl));
	const state =
		workflow === null
			? null
			: parsed(workflowAnswer, workflow, "workflow").state;
	const runsOf = async (status: string, count: number) =>
		workflow === null
			? []
			: parsed(
					runsAnswer,
					await github.rest(
						"GET",
						`${workflowUrl}/runs?${new URLSearchParams({ status, per_page: String(count) })}`,
					),
					"workflow runs",
				).workflow_runs;
	const recent = await runsOf("completed", completedRead);
	const judgedAt = recent.findIndex(
		({ conclusion }) => conclusion !== "cancelled" && conclusion !== "skipped",
	);
	const completed = judgedAt === -1 ? undefined : recent[judgedAt];
	const cancelled = (
		judgedAt === -1 ? recent : recent.slice(0, judgedAt)
	).filter(({ conclusion }) => conclusion === "cancelled").length;
	const [success] = await runsOf("success", 1);
	const runFacts = (entry: z.output<typeof runAnswer>) => ({
		id: entry.id,
		url: entry.html_url,
		event: entry.event,
		created_at: entry.created_at,
	});
	const lastRun =
		completed === undefined
			? null
			: { ...runFacts(completed), conclusion: completed.conclusion };
	const lastSuccess =
		success === undefined
			? null
			: {
					...runFacts(success),
					current_file: (await fileAt(success.head_sha))?.sha === current.sha,
				};
	const cancelledSeries = cancelled >= cancelledLimit;
	const ready =
		state === "active" &&
		fit.problems.length === 0 &&
		!cancelledSeries &&
		lastRun?.conclusion === "success" &&
		lastSuccess?.current_file === true;
	const cancelledNote =
		cancelled === 0
			? ""
			: ` ${plural(cancelled, "newer completed run")} ${cancelled === 1 ? "was" : "were"} cancelled. A concurrency group cancels a waiting run when a newer one queues, and a run that hits its time limit can also show as cancelled.`;
	const next = (() => {
		if (fit.problems.length > 0) {
			const pinned =
				fit.ref === null
					? ""
					: ` The file pins ${fit.ref}. The problems compare it with what this version of workbench-board writes, so an input that a newer version added, and that ${fit.ref} does not read, shows here too.`;
			return `The ${workflowPath} on ${main} does not read what the merged settings need, as file_problems says.${pinned} Show the person file_problems${fit.ref === null ? "" : " and the pinned ref"}. After their yes, call ${tool} with ref set to <tag>, the version of this setup, and replace: true, which opens a pull request that replaces the file at that version. When the person wants to keep ${fit.ref ?? "the pinned version"}, check in the README at that ref which inputs and secrets it reads, and leave out any problem it does not read. Then call check_chores again.`;
		}
		if (state === null) {
			return `GitHub lists no workflow for ${workflowPath} yet. Call check_chores again every 30 seconds, for at most 5 minutes. When GitHub still lists none, give the person https://github.com/${repo}/actions, say that GitHub does not list the workflow, and stop.`;
		}
		if (state !== "active") {
			return `${turnedOff[state] ?? `GitHub reports the workflow as ${state}, so it does not run.`} Turning it on is the person's decision. After their yes, run gh workflow enable ${workflowFile} --repo ${repo}, then call check_chores again.`;
		}
		if (cancelledSeries || (lastRun === null && cancelled > 0)) {
			return `The newest ${plural(cancelled, "completed run")} ${cancelled === 1 ? "was" : "were"} cancelled, which can also mean that ${cancelled === 1 ? "it" : "each"} hit its time limit. Show the person the log of the newest one, from gh run view ${recent[0]?.id} --repo ${repo} --log, and find the cause with them. Then, after their yes, start a run with ${run}.`;
		}
		if (lastRun !== null && lastRun.conclusion !== "success") {
			return `The newest completed run ended as ${lastRun.conclusion ?? "unknown"}, so the workflow does not work now. Show the person its log, from gh run view ${lastRun.id} --repo ${repo} --log, and fix the cause with them. Then, after their yes, start a run with ${run}.`;
		}
		if (lastSuccess === null) {
			return `No run of the workflow has succeeded yet. After the person's yes, start one with ${run}.`;
		}
		if (!lastSuccess.current_file) {
			return `The newest successful run used an older ${workflowPath}, so it does not show that the current file works. The next scheduled run shows it too, but GitHub can start a scheduled run hours late, or only a few a day. Let the person choose: wait for that run and call check_chores again later, or, after their yes, start a run now with ${run}.`;
		}
		return `the workflow is on, it fits the merged settings, and its newest completed run that was not cancelled or skipped succeeded with the current ${workflowPath}, so there is nothing to do.${cancelledNote}`;
	})();
	return {
		...facts,
		workflow_file: true,
		pinned_ref: fit.ref,
		file_problems: fit.problems,
		state,
		last_run: lastRun,
		cancelled_runs: cancelled,
		last_success: lastSuccess,
		ready,
		next,
	};
}
