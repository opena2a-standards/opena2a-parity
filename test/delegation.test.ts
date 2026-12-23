import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

// `opena2a check` starts hackmyagent by name and runs `npx hackmyagent` when PATH has none. The harness
// handed each CLI the PATH it was given, so with no hackmyagent installed the opena2a leg went to npx,
// whatever HMA_BIN held. Each test here runs the harness in a copy of the repository with one fixture and
// stand-ins for the CLIs and for npx. Every stand-in for hackmyagent answers with its own name, and the
// golden holds "requested", the one HMA_BIN is set to; the stand-ins write a line to a log when started.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

type Run = { status: number | null; stdout: string; detail: string; started: string[]; leftovers: string[] };
type Layout = { root: string; bin: string; hma: string; opena2a: string };

function runGate(options: { installedHma?: boolean; installedOpena2a?: boolean; golden?: string; bins?: (at: Layout) => Record<string, string> }): Run {
  // The quote and the space are in every path the harness has to carry through sh.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "parity it's delegated-")));
  const modules = join(root, "node_modules");
  const at: Layout = { root, bin: join(root, "bin"), hma: join(root, "requested.mjs"), opena2a: join(root, "opena2a.mjs") };
  const log = join(root, "started.log");
  const scratch = join(root, "tmp");
  try {
    for (const dir of [at.bin, scratch, join(root, "src"), join(root, "fixtures", "stub", "expected")]) mkdirSync(dir, { recursive: true });
    copyFileSync(join(repoRoot, "src", "run-parity.ts"), join(root, "src", "run-parity.ts"));
    copyFileSync(join(repoRoot, "package.json"), join(root, "package.json"));
    symlinkSync(join(repoRoot, "node_modules"), modules);

    // Answers --version with its own version and any other command line with the name it was given.
    const hma = (name: string, version: string) => `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");
console.log(process.argv.includes("--version") ? ${JSON.stringify(version)} : JSON.stringify({ scanner: ${JSON.stringify(name)} }));
`;
    // Delegates as opena2a check does: hackmyagent by name, then npx when there is none.
    const opena2a = `#!/usr/bin/env node
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args.includes("--version")) console.log("opena2a 2.0.0");
else {
  let r = spawnSync("hackmyagent", args, { stdio: "inherit" });
  if (r.error) r = spawnSync("npx", ["hackmyagent", ...args], { stdio: "inherit" });
  process.exitCode = r.status ?? 1;
}
`;
    const script = (path: string, source: string) => writeFileSync(path, source, { mode: 0o755 });
    script(at.hma, hma("requested", "hackmyagent 1.2.3-requested"));
    script(at.opena2a, opena2a);
    writeFileSync(join(root, "ai-trust.mjs"), `console.log("ai-trust 3.0.0");\n`);
    // A file with no extension is read as a module because of this package.json.
    writeFileSync(join(at.bin, "package.json"), JSON.stringify({ type: "module" }));
    script(join(at.bin, "npx"), hma("npx", "0.0.0-npx"));
    if (options.installedHma) script(join(at.bin, "hackmyagent"), hma("installed", "hackmyagent 9.9.9-installed"));
    if (options.installedOpena2a) script(join(at.bin, "opena2a"), opena2a);
    symlinkSync(process.execPath, join(at.bin, "node"));

    const fixture = join(root, "fixtures", "stub");
    writeFileSync(join(fixture, "contract.yaml"), `description: delegated check stub
kind: package-name
package: ghost
exercises:
  hma: "{BIN} check {PACKAGE} --json"
  opena2a: "{BIN} check {PACKAGE} --json"
participants:
  - hma
  - opena2a
must_match:
  - scanner
may_differ: []
`);
    for (const cli of ["hma", "opena2a"]) writeFileSync(join(fixture, "expected", `${cli}.json`), JSON.stringify({ scanner: options.golden ?? "requested" }));
    writeFileSync(join(fixture, "expected", "ai-trust.skip"), "ai-trust does not exercise this stub");

    const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "src/run-parity.ts"], {
      cwd: root,
      // Nothing but the stand-ins, node and the system directories, so an installed CLI cannot be reached.
      env: {
        PATH: [at.bin, "/usr/bin", "/bin"].join(delimiter),
        TMPDIR: scratch,
        HMA_BIN: `node "${at.hma}"`,
        OPENA2A_BIN: `node "${at.opena2a}"`,
        AI_TRUST_BIN: `node "${join(root, "ai-trust.mjs")}"`,
        PARITY_PROBE_BACKOFF_MS: "1",
        ...options.bins?.(at),
      },
      encoding: "utf8",
      timeout: 30_000,
    });
    const started = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    return {
      status: r.status,
      stdout: r.stdout.replaceAll(root, "<root>"),
      detail: `status ${r.status} ${r.error ?? ""}\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}\nstarted:\n${started.join("\n")}`,
      started,
      leftovers: readdirSync(scratch).filter((name) => name.startsWith("opena2a-parity-bin-")),
    };
  } finally {
    if (existsSync(modules)) unlinkSync(modules);
    rmSync(root, { recursive: true, force: true });
  }
}

const startedBy = (run: Run, name: string) => run.started.filter((line) => line.startsWith(`${name} `));

// OPENA2A_BIN as the path of a built file, and as the name of an installed command.
const OPENA2A_FORMS = [
  { form: "a built file", installedOpena2a: false, bins: undefined },
  { form: "the installed opena2a", installedOpena2a: true, bins: () => ({ OPENA2A_BIN: "opena2a" }) },
];

for (const { form, installedOpena2a, bins } of OPENA2A_FORMS) {
  test(`with no hackmyagent on PATH and OPENA2A_BIN ${form}, the delegated check runs HMA_BIN and never npx`, () => {
    const run = runGate({ installedOpena2a, bins });
    assert.equal(run.status, 0, run.detail);
    assert.deepEqual(startedBy(run, "npx"), [], run.detail);
    // the version line, the hma leg and the opena2a leg
    assert.deepEqual(run.started, ["requested --version", "requested check ghost --json", "requested check ghost --json"], run.detail);
    assert.doesNotMatch(run.stdout, /passed over:/);
    assert.deepEqual(run.leftovers, [], "the directory put on PATH is removed when the run ends");
  });

  test(`with another hackmyagent on PATH and OPENA2A_BIN ${form}, the delegated check runs HMA_BIN and the header names the other`, () => {
    const run = runGate({ installedHma: true, installedOpena2a, bins });
    assert.equal(run.status, 0, run.detail);
    assert.deepEqual(startedBy(run, "installed"), [], run.detail);
    assert.equal(startedBy(run, "requested").length, 3, run.detail);
    assert.match(run.stdout, /^ {2}passed over: {2}<root>\/bin\/hackmyagent is on PATH; the HMA_BIN command is placed before it$/m, run.detail);
  });
}

test("the header shows the version each command answers with, hackmyagent's through PATH", () => {
  const run = runGate({ installedHma: true });
  assert.ok(
    run.stdout.includes(
      [
        `  hackmyagent:  hackmyagent 1.2.3-requested, from HMA_BIN="node "<root>/requested.mjs""`,
        `  opena2a:      opena2a 2.0.0, from OPENA2A_BIN="node "<root>/opena2a.mjs""`,
        `  ai-trust:     ai-trust 3.0.0, from AI_TRUST_BIN="node "<root>/ai-trust.mjs""`,
        "",
      ].join("\n"),
    ),
    run.detail,
  );
});

test("a command that does not answer --version is shown as such and does not end the run", () => {
  const run = runGate({ bins: () => ({ AI_TRUST_BIN: "node missing.mjs" }) });
  assert.equal(run.status, 0, run.detail);
  assert.match(run.stdout, /^ {2}ai-trust: {5}no version \(--version exited 1\), from AI_TRUST_BIN="node missing\.mjs"$/m, run.detail);
});

test('HMA_BIN="hackmyagent" runs the installed copy on both legs, which is then not passed over', () => {
  const run = runGate({ installedHma: true, golden: "installed", bins: () => ({ HMA_BIN: "hackmyagent" }) });
  assert.equal(run.status, 0, run.detail);
  assert.deepEqual(run.started, ["installed --version", "installed check ghost --json", "installed check ghost --json"], run.detail);
  assert.doesNotMatch(run.stdout, /passed over:/);
});

test("HMA_BIN that starts with a variable assignment runs on the delegated leg too", () => {
  const run = runGate({ bins: ({ hma }) => ({ HMA_BIN: `STUB=1 node "${hma}"` }) });
  assert.equal(run.status, 0, run.detail);
  assert.equal(startedBy(run, "requested").length, 3, run.detail);
});

// The limit README.md and --help state: npx puts the directory of the package it runs before PATH.
test("an OPENA2A_BIN that puts its own directory before PATH still finds the hackmyagent there, and the opena2a leg fails", () => {
  const run = runGate({ installedHma: true, bins: ({ bin, opena2a }) => ({ OPENA2A_BIN: `PATH="${bin}:$PATH" node "${opena2a}"` }) });
  assert.equal(run.status, 1, run.detail);
  assert.deepEqual(startedBy(run, "installed"), ["installed check ghost --json"], run.detail);
});
