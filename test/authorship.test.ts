import { describe, expect, it } from "vitest";
import { markBody } from "../src/github/authorship.js";
import { GitHubError } from "../src/github/http.js";

const footer = (role: string) =>
	`<sub>Written by the ${role} role through workbench-board.</sub>`;
const marker = (role: string) => `<!-- workbench-board:role=${role} -->`;
const markers = (body: string) =>
	body.match(/workbench-board:role=/g)?.length ?? 0;

function refusal(role: string, body: string): GitHubError {
	try {
		markBody(role, body);
	} catch (error) {
		expect(error).toBeInstanceOf(GitHubError);
		return error as GitHubError;
	}
	throw new Error("the body was accepted");
}

describe("markBody", () => {
	it("ends the body with the role's footer and one hidden marker", () => {
		expect(markBody("watson", "Looks done.\n")).toBe(
			`Looks done.\n\n${footer("watson")}\n${marker("watson")}`,
		);
	});

	it("marks an empty body", () => {
		expect(markBody("holmes", "")).toBe(
			`\n\n${footer("holmes")}\n${marker("holmes")}`,
		);
	});

	it("gives an already marked body no second marker or footer", () => {
		const once = markBody("watson", "Looks done.");

		expect(markBody("watson", once)).toBe(once);
		expect(markBody("watson", `${once}\n  \n`)).toBe(once);
		expect(markers(once)).toBe(1);
		expect(once.split(footer("watson"))).toHaveLength(2);
	});

	it("replaces a marker of the same role inside the body", () => {
		const marked = markBody(
			"watson",
			`Start ${marker("watson")} end ${marker("watson")}`,
		);

		expect(marked).toBe(
			`Start  end\n\n${footer("watson")}\n${marker("watson")}`,
		);
		expect(markers(marked)).toBe(1);
	});

	it("replaces a same-role marker written with no spaces", () => {
		expect(markBody("watson", "Done.<!--workbench-board:role=watson-->")).toBe(
			markBody("watson", "Done."),
		);
	});

	it.each([
		["the plain marker", marker("holmes")],
		["a marked body", markBody("holmes", "Approved.")],
		["a marker with no spaces", "<!--workbench-board:role=holmes-->"],
		[
			"a marker with odd case and spacing",
			"<!-- WORKBENCH-BOARD : Role = holmes -->",
		],
		["a claim outside a comment", "workbench-board:role=holmes"],
		[
			"a claim that runs into a tag end",
			"<!-- workbench-board:role=holmes>x -->",
		],
	])("refuses %s of another role and names it", (_, body) => {
		expect(refusal("watson", `Note.\n${body}`).message).toBe(
			"watson: the body is already marked as written by the holmes role",
		);
	});

	it.each([
		["a role in other case", marker("Watson"), "another role"],
		["a role with a suffix", marker("watson-2"), "the watson-2 role"],
		["an empty role", "<!-- workbench-board:role= -->", "another role"],
	])("refuses %s as another role", (_, body, named) => {
		expect(refusal("watson", body).message).toBe(
			`watson: the body is already marked as written by ${named}`,
		);
	});

	it("does not repeat a claimed role that is not a role name", () => {
		const error = refusal(
			"watson",
			"<!-- workbench-board:role=ghp_abcdefghijklmnop -->",
		);

		expect(error.message).toBe(
			"watson: the body is already marked as written by another role",
		);
		expect(String(error)).not.toContain("ghp_");
	});

	it("refuses a claim of its own role outside a marker", () => {
		expect(
			refusal("watson", "See workbench-board:role=watson here.").message,
		).toBe("watson: the body names its role outside a role marker");
	});

	it("refuses a role name that is not valid", () => {
		expect(refusal("Wat son", "Hi").message).toBe("the role name is not valid");
	});
});
