import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import * as parity from "../src/run-parity.ts";

// A registry lookup says three things about a package that are measured apart: what a scan of the package
// found (trust level, verdict, scan status), whether the DID it is registered under is active, and whether
// a proof for it can be fetched. A package whose DID was deactivated, and whose proof lookup answered 410,
// held verdict "passed" and trust level 3 in all three CLIs, and every line of the report read
// "[OK] ... 5 must-match fields equal", with nothing to say the five fields were all of the first kind.
//
// A contract's parts block names the part each must_match key reads. The report prints each part a leg
// compared on a line of its own, and names each part it did not compare in the "not compared" suffix of
// the leg's line and of the line that says the CLIs agree. Every value below is made up, and each CLI is
// a stub that prints a file.

type Leg = { golden: unknown; prints?: unknown };

const PACKAGE_KEYS = ["trustLevel", "verdict"];
const ALL_KEYS = [...PACKAGE_KEYS, "did.status", "proof.available"];
const PARTS_ALL = ["parts:", "  package_assessment: [trustLevel, verdict]", "  did_status: [did.status]", "  proof_availability: [proof.available]"];
const PARTS_PACKAGE_ONLY = ["parts:", "  package_assessment: [trustLevel, verdict]", "  did_status: []", "  proof_availability: []"];

// What a stub prints for a package the scan passed, with the DID and the proof in the state given.
const passed = (status: "active" | "deactivated", available: boolean) => ({
  name: "@made-up/server",
  trustLevel: 3,
  verdict: "passed",
  did: { id: "did:example:made-up", status },
  proof: { available, httpStatus: available ? 200 : 410 },
});
// What the three CLIs print today: the package assessment, and no key for the DID or the proof.
const passedWithoutIdentity = { name: "@made-up/server", trustLevel: 3, verdict: "passed" };

// One kind: package-name fixture in a temporary fixtures/ root, with a stub per participant that prints
// `prints` (its golden when omitted). `parts` is the contract's parts block as YAML lines, or none.
function runStubs(mustMatch: string[], parts: string[], legs: Record<string, Leg>): { rc: number; logged: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "parity-parts-"));
  const fixture = join(dir, "fixtures", "stub");
  mkdirSync(join(fixture, "expected"), { recursive: true });
  const clis = Object.keys(legs);
  writeFileSync(join(fixture, "contract.yaml"), [
    "description: parts stub",
    "kind: package-name",
    'package: "@made-up/server"',
    "exercises:",
    ...clis.map((cli) => `  ${cli}: "{BIN}"`),
    "participants:",
    ...clis.map((cli) => `  - ${cli}`),
    "must_match:",
    ...mustMatch.map((key) => `  - ${JSON.stringify(key)}`),
    "may_differ: []",
    ...parts,
    "",
  ].join("\n"));
  const bins = { hma: "unused", opena2a: "unused", "ai-trust": "unused" };
  for (const cli of clis) {
    writeFileSync(join(fixture, "expected", `${cli}.json`), JSON.stringify(legs[cli].golden));
    const out = join(dir, `${cli}.out`);
    writeFileSync(out, JSON.stringify(legs[cli].prints ?? legs[cli].golden));
    bins[cli as keyof typeof bins] = `cat "${out}"`;
  }
  for (const cli of Object.keys(bins).filter((name) => !clis.includes(name))) {
    writeFileSync(join(fixture, "expected", `${cli}.skip`), `${cli} does not exercise this stub`);
  }
  const logged: string[] = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  try {
    const rc = parity.runFixture("stub", bins, { fixtures: join(dir, "fixtures"), actual: join(dir, "actual") });
    return { rc, logged };
  } finally {
    console.error = origError;
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

const threeLegs = (golden: unknown): Record<string, Leg> => ({ hma: { golden }, "ai-trust": { golden }, opena2a: { golden } });
// The lines the harness printed under one leg's line, up to the next line that is not indented.
function linesUnder(logged: string[], legLine: string): string[] {
  const at = logged.findIndex((l) => l.startsWith(legLine));
  assert.notEqual(at, -1, `no line starting ${legLine} in:\n${logged.join("\n")}`);
  const rest = logged.slice(at + 1);
  const end = rest.findIndex((l) => !l.startsWith("  "));
  return end === -1 ? rest : rest.slice(0, end);
}

const PACKAGE_LINE = '  package assessment (of the package alone, not of its DID or of a proof for it): trustLevel=3, verdict="passed"';
const NOT_COMPARED_LEG =
  "; not compared: DID status, proof availability (read by no must-match key its golden carries; a result for another part does not stand for them)";
const NOT_COMPARED_FIXTURE =
  "; not compared: DID status, proof availability (read by no must-match key; a result for another part does not stand for them)";

test("a passed package with an active DID prints the package assessment, the DID's status and the proof on a line each", () => {
  const r = runStubs(ALL_KEYS, PARTS_ALL, threeLegs(passed("active", true)));
  const lines = r.logged.join("\n");
  assert.equal(r.rc, 0, lines);
  for (const cli of ["hma", "ai-trust", "opena2a"]) {
    assert.ok(r.logged.includes(`[OK]   stub × ${cli}: 4 must-match fields equal apart from object key order`), lines);
    assert.deepEqual(linesUnder(r.logged, `[OK]   stub × ${cli}:`), [PACKAGE_LINE, '  DID status: did.status="active"', "  proof availability: proof.available=true"]);
  }
  assert.ok(r.logged.includes("[OK]   stub: hma, ai-trust, opena2a agree on every must-match field their goldens carry"), lines);
  assert.ok(!lines.includes("not compared"), lines);
});

test("a passed package with a deactivated DID still passes parity, and its DID's status is printed apart from the verdict", () => {
  const r = runStubs(ALL_KEYS, PARTS_ALL, threeLegs(passed("deactivated", false)));
  const lines = r.logged.join("\n");
  // the CLIs agree with their goldens and with each other, so the fixture passes: parity is not a verdict on the package
  assert.equal(r.rc, 0, lines);
  for (const cli of ["hma", "ai-trust", "opena2a"]) {
    assert.deepEqual(linesUnder(r.logged, `[OK]   stub × ${cli}:`), [PACKAGE_LINE, '  DID status: did.status="deactivated"', "  proof availability: proof.available=false"]);
  }
  // no line holds the verdict and the DID's status together, and the verdict's line says what it is of
  for (const line of r.logged.filter((l) => l.includes('verdict="passed"'))) {
    assert.ok(!line.includes("did.status") && !line.includes("proof.available"), line);
    assert.ok(line.includes("of the package alone, not of its DID or of a proof for it"), line);
  }
});

test("a passed line for a package whose DID and proof no key reads says so, on each leg and on the line that says the CLIs agree", () => {
  // what the CLIs print today, whether the package's DID is active or deactivated: neither shows in the output
  const r = runStubs(PACKAGE_KEYS, PARTS_PACKAGE_ONLY, threeLegs(passedWithoutIdentity));
  const lines = r.logged.join("\n");
  assert.equal(r.rc, 0, lines);
  for (const cli of ["hma", "ai-trust", "opena2a"]) {
    assert.ok(r.logged.includes(`[OK]   stub × ${cli}: 2 must-match fields equal apart from object key order${NOT_COMPARED_LEG}`), lines);
    assert.deepEqual(linesUnder(r.logged, `[OK]   stub × ${cli}:`), [PACKAGE_LINE]);
  }
  assert.ok(r.logged.includes(`[OK]   stub: hma, ai-trust, opena2a agree on every must-match field their goldens carry${NOT_COMPARED_FIXTURE}`), lines);
  // every [OK] line of the fixture names the two parts it does not cover
  for (const line of r.logged.filter((l) => l.startsWith("[OK]"))) assert.ok(line.includes("not compared: DID status, proof availability"), line);
  // a part left out of the block is one no key reads, as an empty one is
  const leftOut = runStubs(PACKAGE_KEYS, ["parts:", "  package_assessment: [trustLevel, verdict]"], threeLegs(passedWithoutIdentity));
  assert.deepEqual(leftOut.logged, r.logged);
});

test("a CLI whose golden omits the DID's status has that part named as not compared on its own leg only", () => {
  const r = runStubs(ALL_KEYS, PARTS_ALL, {
    hma: { golden: passed("deactivated", false) },
    "ai-trust": { golden: passedWithoutIdentity },
  });
  const lines = r.logged.join("\n");
  assert.equal(r.rc, 0, lines);
  assert.ok(r.logged.includes("[OK]   stub × hma: 4 must-match fields equal apart from object key order"), lines);
  assert.ok(r.logged.includes(`[OK]   stub × ai-trust: 4 must-match fields equal apart from object key order${NOT_COMPARED_LEG}`), lines);
  assert.deepEqual(linesUnder(r.logged, "[OK]   stub × ai-trust:"), [PACKAGE_LINE]);
  // one golden carries the keys, so the fixture compared each part
  assert.ok(r.logged.includes("[OK]   stub: hma, ai-trust agree on every must-match field their goldens carry"), lines);
});

test("a DID's status is compared like any must-match key: with the CLI's golden, and between the CLIs", () => {
  // the golden records a deactivated DID and the CLI now prints an active one, with the same verdict
  const drifted = runStubs(ALL_KEYS, PARTS_ALL, { hma: { golden: passed("deactivated", false), prints: passed("active", false) } });
  assert.equal(drifted.rc, 1, drifted.logged.join("\n"));
  assert.ok(drifted.logged.some((l) => l.includes("[FAIL] stub × hma: 1 must-match field(s) drifted")), drifted.logged.join("\n"));
  assert.ok(drifted.logged.includes('  at did.status:\n    expected: "deactivated"\n    actual:   "active"'), drifted.logged.join("\n"));
  // a leg that failed prints no part as compared
  assert.ok(!drifted.logged.some((l) => l.startsWith("  package assessment") || l.startsWith("  DID status")), drifted.logged.join("\n"));
  // two CLIs that give the same verdict and a different status for the DID differ
  const differ = runStubs(ALL_KEYS, PARTS_ALL, { hma: { golden: passed("deactivated", false) }, "ai-trust": { golden: passed("active", false) } });
  assert.equal(differ.rc, 1, differ.logged.join("\n"));
  assert.ok(differ.logged.some((l) => l.includes("[FAIL] stub: 1 must-match field(s) differ between CLIs")), differ.logged.join("\n"));
  assert.ok(!differ.logged.some((l) => l.includes("agree on every must-match field")), differ.logged.join("\n"));
});

test("a contract without a parts block is reported as before", () => {
  const r = runStubs(PACKAGE_KEYS, [], threeLegs(passedWithoutIdentity));
  assert.equal(r.rc, 0, r.logged.join("\n"));
  assert.deepEqual(r.logged.filter((l) => !l.startsWith("[SKIP]")), [
    "[OK]   stub × hma: 2 must-match fields equal apart from object key order",
    "[OK]   stub × ai-trust: 2 must-match fields equal apart from object key order",
    "[OK]   stub × opena2a: 2 must-match fields equal apart from object key order",
    "[OK]   stub: hma, ai-trust, opena2a agree on every must-match field their goldens carry",
  ]);
});

test("partsReport reads a mapped key at the mapped path and cuts a long value", () => {
  const parts = { package_assessment: ["verdict", "detail"] };
  const doc = { result: { verdict: "passed" }, detail: "x".repeat(200) };
  const { lines, notCompared } = parity.partsReport(parts, ["verdict", "detail"], [{ golden: doc, actual: doc, keyPaths: { verdict: "result.verdict" } }]);
  assert.deepEqual(lines, [
    `  package assessment (of the package alone, not of its DID or of a proof for it): verdict (read at result.verdict)="passed", detail=${`"${"x".repeat(200)}"`.slice(0, 80)}…`,
  ]);
  assert.equal(notCompared, "DID status, proof availability (read by no must-match key its golden carries; a result for another part does not stand for them)");
  // one part not compared is named in the singular
  const one = parity.partsReport({ package_assessment: ["verdict"], did_status: ["did"] }, ["verdict", "did"], [{ golden: { verdict: "passed", did: "x" }, actual: { verdict: "passed", did: "x" } }]);
  assert.equal(one.notCompared, "proof availability (read by no must-match key its golden carries; a result for another part does not stand for it)");
  // no block, no line and no suffix
  assert.deepEqual(parity.partsReport(undefined, ["verdict"], [{ golden: doc, actual: doc }]), { lines: [], notCompared: undefined });
});

test("a parts block the report cannot place fails the contract before any CLI runs", () => {
  const mustMatch = ["verdict", "did.status"];
  const ok = { package_assessment: ["verdict"], did_status: ["$.did.status"], proof_availability: null };
  assert.deepEqual(parity.partsProblems({ must_match: mustMatch, parts: ok as never }), []);
  assert.deepEqual(parity.partsProblems({ must_match: mustMatch }), []);
  const problems = (parts: unknown) => parity.partsProblems({ must_match: mustMatch, parts: parts as never });
  assert.deepEqual(problems(null), ["parts is not a mapping from a part (package_assessment, did_status, proof_availability) to the must_match keys that read it"]);
  assert.deepEqual(problems([]), ["parts is not a mapping from a part (package_assessment, did_status, proof_availability) to the must_match keys that read it"]);
  assert.deepEqual(problems({ package_assessment: ["verdict", "did.status"], identity: [] }), [
    "parts entry identity is not one of package_assessment, did_status, proof_availability",
  ]);
  assert.deepEqual(problems({ package_assessment: "verdict", did_status: ["did.status", 3] }), [
    'parts entry package_assessment is not a list of must_match keys: "verdict"',
    "parts entry did_status entry 2 is not a key string: 3",
    "parts lists must_match key verdict under no part; list it under one of package_assessment, did_status, proof_availability",
  ]);
  assert.deepEqual(problems({ package_assessment: ["verdict", "did.status"], did_status: ["did.status"], proof_availability: ["proof"] }), [
    "parts entry did_status lists did.status, which parts entry package_assessment already lists; list each must_match key under one part",
    "parts entry proof_availability lists proof, which is not listed under must_match, so no comparison reads it; list only must_match keys",
  ]);
  // through runFixture: the contract fails with exit 2 and names the entry
  const r = runStubs(["verdict", "did.status"], ["parts:", "  package_assessment: [verdict]"], { hma: { golden: { verdict: "passed", did: { status: "active" } } } });
  assert.equal(r.rc, 2, r.logged.join("\n"));
  assert.deepEqual(r.logged, [
    "[stub] contract.yaml parts lists must_match key did.status under no part; list it under one of package_assessment, did_status, proof_availability",
  ]);
});

// The committed fixtures that compare a package's verdict or trust level: each says which part every
// must_match key reads, so `npm run parity` prints no passed line for a registered package that leaves
// the DID's status and the proof unnamed.
test("every committed package-name fixture that compares a verdict or a trust level carries a parts block the harness accepts", () => {
  const fixturesDir = fileURLToPath(new URL("../fixtures", import.meta.url));
  const checked: string[] = [];
  for (const name of readdirSync(fixturesDir)) {
    let contract: { kind?: string; must_match?: string[]; parts?: Record<string, string[]> };
    try {
      contract = parseYaml(readFileSync(join(fixturesDir, name, "contract.yaml"), "utf8"));
    } catch {
      continue; // test/fixture-set.test.ts names an entry without a contract
    }
    const keys = contract.must_match ?? [];
    if (contract.kind !== "package-name" || !(keys.includes("verdict") || keys.includes("trustLevel"))) continue;
    checked.push(name);
    assert.ok(contract.parts, `fixtures/${name}/contract.yaml compares a package's verdict or trust level and has no parts block (docs/contract-model.md)`);
    assert.deepEqual(parity.partsProblems(contract as never), [], name);
    for (const key of ["verdict", "trustLevel"].filter((k) => keys.includes(k))) {
      assert.ok(contract.parts.package_assessment?.includes(key), `fixtures/${name}/contract.yaml lists ${key} under a part other than package_assessment`);
    }
  }
  assert.ok(checked.includes("check-registered-ai") && checked.includes("check-registered-ai-pypi"), `checked: ${checked.join(", ")}`);
});

// The committed fixture, run with a stub in place of each CLI that prints that CLI's golden: no registry
// is called. Before the harness read the block, these lines were the bare "[OK] ... 5 must-match fields
// equal" for a package whose DID may be deactivated.
test("check-registered-ai prints the package assessment apart and names DID status and proof availability as not compared", () => {
  const fixturesDir = fileURLToPath(new URL("../fixtures", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "parity-parts-committed-"));
  const golden = (cli: string) => join(fixturesDir, "check-registered-ai", "expected", `${cli}.json`);
  // the fixture's command line follows the golden's path, which sh passes to cat as $0
  const stub = (cli: string) => `sh -c 'cat "$0"' "${golden(cli)}"`;
  const logged: string[] = [];
  const origError = console.error;
  const origLog = console.log;
  console.error = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  console.log = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  let rc: number;
  try {
    rc = parity.runFixture("check-registered-ai", { hma: stub("hma"), opena2a: stub("opena2a"), "ai-trust": stub("ai-trust") }, { fixtures: fixturesDir, actual: join(dir, "actual") });
  } finally {
    console.error = origError;
    console.log = origLog;
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(rc, 0, logged.join("\n"));
  const packageLine =
    '  package assessment (of the package alone, not of its DID or of a proof for it): trustLevel=3, name="@modelcontextprotocol/server-filesystem", verdict="passed", packageType="mcp_server", scanStatus="warnings"';
  assert.deepEqual(logged, [
    ...["hma", "ai-trust", "opena2a"].flatMap((cli) => [
      `[OK]   check-registered-ai × ${cli}: 5 must-match fields equal apart from object key order${NOT_COMPARED_LEG}`,
      packageLine,
    ]),
    `[OK]   check-registered-ai: hma, ai-trust, opena2a agree on every must-match field their goldens carry${NOT_COMPARED_FIXTURE}`,
  ]);
});
