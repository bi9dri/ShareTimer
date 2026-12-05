import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const GENERATED_DIR = join(process.cwd(), "spec", ".generated");

function run(command, args) {
  execFileSync(command, args, { stdio: "inherit" });
}

function quint(args) {
  run("pnpm", ["exec", "quint", ...args]);
}

rmSync(GENERATED_DIR, { recursive: true, force: true });
mkdirSync(GENERATED_DIR, { recursive: true });

const specs = [
  {
    name: "session",
    file: "spec/session_lifecycle.qnt",
    seed: "0x53543734",
  },
  {
    name: "connection",
    file: "spec/connection_lifecycle.qnt",
    seed: "0x53543735",
  },
];

for (const spec of specs) {
  quint(["typecheck", spec.file]);
  quint([
    "test",
    "--backend",
    "typescript",
    "--seed",
    spec.seed,
    "--out-itf",
    join(GENERATED_DIR, `${spec.name}_test_{test}_{seq}.itf.json`),
    spec.file,
  ]);
  quint([
    "run",
    "--backend",
    "typescript",
    "--seed",
    spec.seed,
    "--max-samples",
    "300",
    "--max-steps",
    "40",
    "--invariant",
    "inv",
    "--verbosity",
    "1",
    spec.file,
  ]);
  quint([
    "run",
    "--backend",
    "typescript",
    "--seed",
    spec.seed,
    "--max-samples",
    "20",
    "--n-traces",
    "20",
    "--max-steps",
    "40",
    "--invariant",
    "inv",
    "--verbosity",
    "0",
    "--out-itf",
    join(GENERATED_DIR, `${spec.name}_trace_{seq}.itf.json`),
    spec.file,
  ]);
}

run("pnpm", ["exec", "vp", "test", "--config", "vitest.mbt.config.ts"]);
