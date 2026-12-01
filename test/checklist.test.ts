import { describe, expect, it } from "vitest";
import {
	type Checklist,
	isFullyTicked,
	parseChecklist,
	textsOf,
	tick,
	tickedTexts,
} from "../src/board/checklist.js";

function parsed(body: string): Checklist {
	const checklist = parseChecklist(body);
	if (checklist === null) throw new Error("the body did not parse");
	return checklist;
}

const lines = (...entries: string[]) => entries.join("\n");

describe("parseChecklist", () => {
	it("reads every bullet style, indent, box case, line ending and trailing space", () => {
		const checklist = parsed(
			lines(
				"- [ ] dash item\r",
				"* [x] star item",
				"+ [X] plus item  ",
				"    - [ ] indented item\t",
				"not a checklist line",
				"- [ ]",
				"",
			),
		);

		expect(textsOf(checklist)).toEqual([
			"dash item",
			"star item",
			"plus item",
			"indented item",
		]);
		expect(tickedTexts(checklist)).toEqual(["star item", "plus item"]);
	});

	it.each([
		[
			"an unclosed fence runs to the end of the body",
			lines("- [ ] before", "```", "- [ ] inside"),
			["before"],
			[],
		],
		[
			"a four-space fence line after a blank line is indented code",
			lines(
				"<!-- acceptance-criteria -->",
				"",
				"    ```",
				"- [x] A",
				"- [ ] B",
			),
			["A", "B"],
			["A"],
		],
		[
			"a fence inside a list item ends with the item",
			lines("- [ ] a", "  ```php", "  code", "- [x] b", "  ```"),
			["a", "b"],
			["b"],
		],
		[
			"a task item inside a blockquote",
			lines("> - [x] quoted", "- [ ] plain"),
			["quoted", "plain"],
			["quoted"],
		],
		[
			"a nested task item",
			lines("- [ ] parent", "  - [x] child"),
			["parent", "child"],
			["child"],
		],
		[
			"an ordered task item",
			lines("1. [x] first step", "2) [ ] second step"),
			["first step", "second step"],
			["first step"],
		],
		[
			"a fence indented inside a list item",
			lines(
				"- [ ] outer",
				"- example:",
				"    ```",
				"    - [ ] inner",
				"    ```",
				"- [ ] after",
			),
			["outer", "after"],
			[],
		],
		[
			"inline code with backticks in an info string, which opens no fence",
			lines("```foo``` bar", "- [ ] still a criterion"),
			["still a criterion"],
			[],
		],
		[
			"a tilde fence whose info string holds backticks",
			lines("~~~ info with `ticks`", "- [ ] fenced", "~~~", "- [ ] after"),
			["after"],
			[],
		],
		[
			"a shorter closing fence, which does not close the fence",
			lines(
				"````",
				"- [ ] fenced",
				"```",
				"- [ ] still fenced",
				"````",
				"- [ ] after",
			),
			["after"],
			[],
		],
		[
			"a box with no space before the text, which is no task item",
			lines("- [x]text", "- [x]: /u", "- [ ] ok"),
			["ok"],
			[],
		],
		[
			"lines that end in a lone carriage return",
			"- [x] one\r- [ ] two\r",
			["one", "two"],
			["one"],
		],
		[
			"the role footer and marker this product appends",
			lines(
				"<!-- acceptance-criteria -->",
				"",
				"## Acceptance Criteria",
				"",
				"- [x] last",
				"",
				"<sub>Written by the watson role through workbench-board.</sub>",
				"<!-- workbench-board:role=watson -->",
			),
			["last"],
			["last"],
		],
	])("reads %s", (_name, body, texts, ticked) => {
		const checklist = parsed(body);

		expect(textsOf(checklist)).toEqual(texts);
		expect(tickedTexts(checklist)).toEqual(ticked);
	});

	it("parses a line with a very long run of spaces", () => {
		const text = `start${" ".repeat(100_000)}end`;

		expect(textsOf(parsed(`- [ ] ${text}`))).toEqual([text]);
	});

	it("keeps duplicate texts as separate lines", () => {
		const checklist = parsed(lines("- [x] same", "- [ ] same"));

		expect(
			checklist.criteria.map(({ text, ticked }) => [text, ticked]),
		).toEqual([
			["same", true],
			["same", false],
		]);
		expect(textsOf(checklist)).toEqual(["same"]);
	});

	it("treats a body that is not well-formed Unicode as unparseable", () => {
		expect(parseChecklist(lines("\ud800", "- [x] kept", "- [ ] open"))).toBe(
			null,
		);
	});
});

describe("isFullyTicked", () => {
	it("is true only when every line with the text is ticked", () => {
		const checklist = parsed(
			lines(
				"- [x] done",
				"- [X] done",
				"- [ ] open",
				"- [x] mixed",
				"- [ ] mixed",
			),
		);

		expect(isFullyTicked(checklist, "done")).toBe(true);
		expect(isFullyTicked(checklist, "open")).toBe(false);
		expect(isFullyTicked(checklist, "mixed")).toBe(false);
	});
});

describe("tick", () => {
	it("ticks only the named lines and keeps line endings and trailing space", () => {
		const body = lines(
			"- [ ] dash item\r",
			"* [ ] star item  ",
			"    + [ ] indented item\t",
			"",
		);

		expect(tick(parsed(body), ["dash item", "star item"])).toBe(
			lines(
				"- [x] dash item\r",
				"* [x] star item  ",
				"    + [ ] indented item\t",
				"",
			),
		);
	});

	it("ticks every line that carries a named text, a mixed pair included", () => {
		const body = lines(
			"- [x] repeated",
			"- [ ] repeated",
			"- [ ] other",
			"- [ ] repeated",
		);

		expect(tick(parsed(body), ["repeated"])).toBe(
			lines(
				"- [x] repeated",
				"- [x] repeated",
				"- [ ] other",
				"- [x] repeated",
			),
		);
	});

	it("leaves a ticked X and every fenced line as they are", () => {
		const body = lines(
			"- [X] upper",
			"- [ ] real",
			"```markdown",
			"- [ ] fenced backtick",
			"~~~",
			"- [ ] still fenced",
			"```",
			"~~~~",
			"- [ ] fenced tilde",
			"~~~~~",
			"- [ ] after fences",
		);

		expect(
			tick(parsed(body), [
				"upper",
				"real",
				"fenced backtick",
				"still fenced",
				"fenced tilde",
				"after fences",
			]),
		).toBe(
			body
				.replace("- [ ] real", "- [x] real")
				.replace("- [ ] after", "- [x] after"),
		);
	});

	it("ticks a blockquoted and an ordered item in place", () => {
		const body = lines("> - [ ] quoted", "> - [ ] other", "1. [ ] step");

		expect(tick(parsed(body), ["quoted", "step"])).toBe(
			lines("> - [x] quoted", "> - [ ] other", "1. [x] step"),
		);
	});

	it("carries a previous checklist's ticks onto unchanged texts only", () => {
		const previous = parsed(
			lines("- [x] kept criterion", "- [X] old wording", "- [ ] still open"),
		);
		const next = lines(
			"- [ ] still open",
			"- [ ] new wording",
			"- [ ] kept criterion",
			"- [x] caller ticked",
			"- [ ] brand new",
		);

		expect(tick(parsed(next), tickedTexts(previous))).toBe(
			next.replace("- [ ] kept", "- [x] kept"),
		);
	});
});
