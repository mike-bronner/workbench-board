import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { releaseTag } from "../settings/chores-workflow.js";
import { login } from "../settings/schema.js";

const readme = new URL("../../README.md", import.meta.url);
const onboarding = "Onboard a new owner";
const parts = ["Who does what", "A user-owned board", "Onboarding steps"];

const description =
	"Set up a GitHub owner's boards for workbench-board, from any starting state to boards the dev team can work, with the person's yes before each write.";

interface Heading {
	level: number;
	title: string;
	line: number;
}

function headings(lines: string[]): Heading[] {
	const found: Heading[] = [];
	let fenced = false;
	lines.forEach((line, index) => {
		if (/^\s*```/.test(line)) fenced = !fenced;
		const match = fenced ? null : /^(#{1,6}) (.+)$/.exec(line);
		if (match?.[1] !== undefined && match[2] !== undefined) {
			found.push({ level: match[1].length, title: match[2], line: index });
		}
	});
	return found;
}

export function readmeSection(text: string, title: string): string {
	const lines = text.split("\n");
	const all = headings(lines);
	const matches = all.filter((heading) => heading.title === title);
	const [heading] = matches;
	if (heading === undefined || matches.length > 1) {
		throw new Error(
			`the README has ${matches.length === 0 ? "no" : "more than one"} section "${title}", so the setup steps cannot be served`,
		);
	}
	const end = all.find(
		(next) => next.line > heading.line && next.level <= heading.level,
	);
	return lines.slice(heading.line, end?.line).join("\n").trim();
}

export function promptRules(text: string): string {
	const lines = readmeSection(text, onboarding).split("\n");
	const start = lines.indexOf("Rules:");
	const end = lines.findIndex((line, index) => index > start && line === "```");
	if (start === -1 || end === -1) {
		throw new Error(
			`the README prompt of "${onboarding}" has no Rules block, so the setup steps cannot be served`,
		);
	}
	return lines
		.slice(start + 1, end)
		.join("\n")
		.trim();
}

export function namedSections(steps: string): string[] {
	const named = [...steps.matchAll(/Read ("[^"]+"(?:(?:, | and )"[^"]+")*)/g)]
		.flatMap(([, list = ""]) =>
			[...list.matchAll(/"([^"]+)"/g)].map(([, name = ""]) => name),
		)
		.filter((name) => !parts.includes(name));
	return [...new Set(named)];
}

function ownerLine(owner: string | undefined): string {
	return owner === undefined
		? "- Owner: none was given. Before step 1, ask the person which GitHub owner's boards to set up. Offer gh's active login, from `gh api user --jq .login`, and its organizations, from `gh api user/orgs --jq '.[].login'`. Use the answer only when it is a GitHub login: at most 39 letters, digits and hyphens, starting with a letter or a digit. Wherever the steps show `<owner>`, use it."
		: `- Owner: \`${owner}\`. Wherever the steps show \`<owner>\`, use it.`;
}

export function setupPrompt(text: string, owner?: string): string {
	const steps = parts.map((title) => readmeSection(text, title));
	const named = namedSections(steps.join("\n")).map((title) =>
		readmeSection(text, title),
	);
	return [
		"# workbench-board setup",
		"You run the setup command of the workbench-board server, as the person's agent. Work through the onboarding steps below in order. They are the steps of the section \"Onboard a new owner\" of the workbench-board README at this server's version, with the rules of its prompt, and the README sections that the steps name follow them.",
		[
			ownerLine(owner),
			`- Version: the server cannot tell which ref it was started from. Before step 1, run \`claude mcp get workbench-board | grep -E '^  (Scope|Args):'\`. When \`Args\` end in \`github:mike-bronner/workbench-board#<ref>\`, and \`<ref>\` is a release tag that matches the regular expression \`${releaseTag.source}\` in full, such as \`v1.2.0\`, or a commit SHA of exactly 40 hex digits, use that ref wherever the steps show \`<tag>\`. When there is no such entry, or its ref has another form, ask the person for the tag, and use the answer only when it has one of those two forms.`,
			"- Tools: call only the tools that start with `mcp__workbench-board__`, as step 2 says. In Claude Code, they belong to the same server as the command `/mcp__workbench-board__setup`. When this command came from another server, such as one that a plugin starts, step 2 says what to do.",
		].join("\n"),
		"## Rules",
		promptRules(text),
		...steps,
		"## Sections the steps name",
		...named,
	].join("\n\n");
}

export function registerSetupPrompt(server: McpServer) {
	server.registerPrompt(
		"setup",
		{
			title: "Set up workbench-board",
			description,
			argsSchema: z.object({
				owner: z
					.string()
					.optional()
					.describe(
						"The GitHub organization or user account whose boards to set up. Leave it out to be asked.",
					),
			}),
		},
		({ owner }) => {
			const given = owner?.trim() === "" ? undefined : owner?.trim();
			if (given !== undefined && !login.safeParse(given).success) {
				throw new Error(
					"owner must be a GitHub login: at most 39 letters, digits and hyphens, starting with a letter or a digit",
				);
			}
			return {
				description,
				messages: [
					{
						role: "user",
						content: {
							type: "text",
							text: setupPrompt(readFileSync(readme, "utf8"), given),
						},
					},
				],
			};
		},
	);
}
