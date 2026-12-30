import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "..", "..");
const read = (rel: string): string => readFileSync(join(root, rel), "utf8");

const skill = read(".agents/skills/housing-toolset/SKILL.md");
const architecture = read("docs/architecture.md");
const workflow = read("docs/workflow.md");
const readme = read("README.md");
const coreCliSource = read("src/cli.ts");
const browserCliSource = read("src/browser/cli.ts");
const mcpSource = read("src/mcp-server.ts");

const coreCommands = new Set([...coreCliSource.matchAll(/case '([a-z][a-z-]*)':/g)].map((m) => m[1]));
const browserCommands = new Set(
  [...browserCliSource.matchAll(/args\.command === ['"]([a-z][a-z-]*)['"]/g)].map((m) => m[1]),
);
const toolsBlock = /const TOOLS = \[([\s\S]*?)\] as const;/.exec(mcpSource)?.[1] ?? "";
const mcpTools = new Set([...toolsBlock.matchAll(/\bname: '([a-z][a-z-]*)'/g)].map((m) => m[1]));

const requiredCommands = ["status", "list", "show", "prepare", "approve", "send", "verify", "thread", "release", "resume"];

test("skill, docs and README exist and the skill covers the required safety rules", () => {
  for (const word of ["city of Karlsruhe", "Pfinztal", "Ettlingen", "Rheinstetten", "Stutensee"]) {
    assert.ok(skill.includes(word), `skill must mention ${word}`);
  }
  for (const rule of [
    "Never sign anything",
    "Never invent approval",
    "Never call Browser MCP directly",
    "Never store or print secrets",
    "Never solve, tick, bypass or retry a bot check",
    "human_check_required",
    "sent_unverified",
    "Zusicherung",
    "Umzugskosten",
    "Stadt Karlsruhe",
    "prepare",
    "approve",
    "send",
    "verify",
    "thread",
  ]) {
    assert.ok(skill.includes(rule), `skill must cover: ${rule}`);
  }
  for (const state of ["prepared", "approved", "sending", "sent", "verified", "sent_unverified", "failed"]) {
    assert.ok(skill.includes(`\`${state}\``), `skill must describe state ${state}`);
  }
  for (const heading of ["## Components", "## Browser worker", "## Ledger, audit and state machine", "## Human-check handoff"]) {
    assert.ok(architecture.includes(heading), `architecture must include ${heading}`);
  }
  assert.match(architecture, /one tab|one-tab invariant|one owned tab/i);
  assert.match(architecture, /approval/i);
  assert.match(architecture, /sent_unverified/);
  assert.match(architecture, /audit/i);
  assert.match(architecture, /human check|human-check/i);
});

test("workflow contains the exact German template and the Zusicherung steps", () => {
  for (const part of [
    "Betreff: Bitte um Mietangebot für das Jobcenter Karlsruhe",
    "ich interessiere mich für Ihre Anzeige „[Titel]“ in der [Straße].",
    "Bevor ich einen Mietvertrag unterschreibe, muss das Jobcenter Karlsruhe die Miete und die Kaution vorab genehmigen.",
    "Kaltmiete monatlich",
    "kalte Nebenkosten/Betriebskosten monatlich, ohne Heizung",
    "Heizkosten monatlich",
    "Warmmiete insgesamt",
    "Kaution in Euro",
    "Kündigungsfrist",
    "Zusicherung",
    "Umzugskosten",
    "jobcenter.digital",
    "Brauerstraße 10",
    "Stadt Karlsruhe (Stadtkreis Karlsruhe)",
    "Pfinztal",
    "Ettlingen",
    "Rheinstetten",
    "Stutensee",
  ]) {
    assert.ok(workflow.includes(part), `workflow must include: ${part}`);
  }
});

test("README documents setup, environment variables and the live-send block", () => {
  for (const part of [
    "Node.js **22.18 or newer**",
    "npm run verify",
    "HOUSING_TOOLSET_HOME",
    "BROWSERMCP_HOST",
    "HOUSING_TOOLSET_IDLE_MS",
    "HOUSING_TOOLSET_MCP_COMMAND",
    "HOUSING_TOOLSET_MCP_ARGS",
    "Live sends are blocked",
    "docs/architecture.md",
    "docs/workflow.md",
    ".agents/skills/housing-toolset/SKILL.md",
    "ln -s",
  ]) {
    assert.ok(readme.includes(part), `README must include: ${part}`);
  }
});

test("skill and docs reference only implemented CLI and MCP commands", () => {
  const allDocs = [skill, architecture, workflow, readme].join("\n");
  for (const required of requiredCommands) {
    assert.ok(skill.includes(required), `skill must mention command ${required}`);
  }
  for (const cmd of ["status", "list", "show", "prepare", "approve", "send", "verify", "thread"]) {
    assert.ok(coreCommands.has(cmd), `core CLI must implement ${cmd}`);
    assert.ok(mcpTools.has(cmd), `MCP server must implement ${cmd}`);
  }
  for (const cmd of ["status", "run", "resume", "release", "stop"]) {
    assert.ok(browserCommands.has(cmd), `browser CLI must implement ${cmd}`);
  }
  const cliRefs = [...allDocs.matchAll(/node src\/cli\.ts ([a-z][a-z-]*)/g)].map((m) => m[1]);
  for (const cmd of cliRefs) {
    assert.ok(coreCommands.has(cmd), `documented core CLI command is not implemented: ${cmd}`);
  }
  const browserRefs = [...allDocs.matchAll(/node src\/browser\/cli\.ts ([a-z][a-z-]*)/g)].map((m) => m[1]);
  for (const cmd of browserRefs) {
    assert.ok(browserCommands.has(cmd), `documented browser CLI command is not implemented: ${cmd}`);
  }
  const mcpRefs = [...allDocs.matchAll(/"name\s*:\s*"([a-z][a-z-]*)"/g)].map((m) => m[1]);
  for (const name of mcpRefs) {
    assert.ok(mcpTools.has(name), `documented MCP tool is not implemented: ${name}`);
  }
  // Each required core command must have both a CLI and an MCP example/name in the skill.
  for (const cmd of ["status", "list", "show", "prepare", "approve", "send", "verify", "thread"]) {
    assert.ok(skill.includes(`node src/cli.ts ${cmd}`), `skill lacks CLI example for ${cmd}`);
    assert.ok(skill.includes(`\`${cmd}\``), `skill lacks MCP name for ${cmd}`);
  }
});
