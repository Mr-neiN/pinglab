#!/usr/bin/env node
/**
 * Run every `lib/*.test.mjs` suite and say which ones failed.
 *
 * The list of suites is not repeated in the workflows any more: a test added next to a fix is
 * picked up here, so it cannot stay out of CI the way a hand-written list lets it. Each suite
 * runs as its own process, in file name order, with its output passed straight through, and a
 * failure does not stop the rest - one run says everything that is broken.
 *
 * Usage:
 *   node scripts/run-tests.mjs            every suite
 *   node scripts/run-tests.mjs config wifi  only the suites whose file name contains one of
 *                                          these (for a quick loop while working)
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LIB = join(ROOT, "lib");

const all = readdirSync(LIB)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort();
const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const picked = filters.length ? all.filter((name) => filters.some((f) => name.includes(f))) : all;

if (!picked.length) {
  console.error(`No suite matches ${filters.join(", ")}. Suites: ${all.join(", ")}`);
  process.exit(1);
}

/** The last lines a failing suite printed, short enough for a run annotation. */
function failureTail(run) {
  const text = String(run.stderr || "").trim() || String(run.stdout || "").trim();
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.slice(-3).join(" / ").slice(0, 400);
}

/** A workflow command value: GitHub reads these as data, so escape its own markers. */
function workflowText(value) {
  return String(value).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

const failed = [];
const startedAt = Date.now();
for (const name of picked) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const at = Date.now();
  // On GitHub the output is kept so the failing assertion can be named in the annotation; a
  // local run passes it straight through and keeps nothing.
  const capture = Boolean(process.env.GITHUB_ACTIONS);
  const run = spawnSync(process.execPath, [join(LIB, name)], capture ? { encoding: "utf8" } : { stdio: "inherit" });
  if (capture) {
    if (run.stdout) process.stdout.write(run.stdout);
    if (run.stderr) process.stderr.write(run.stderr);
  }
  const seconds = ((Date.now() - at) / 1000).toFixed(1);
  if (run.status === 0) {
    process.stdout.write(`--- ${name}: passed (${seconds}s)\n`);
  } else {
    failed.push({ name, how: run.signal ? `signal ${run.signal}` : `exit ${run.status}`, seconds, tail: failureTail(run) });
    process.stdout.write(`--- ${name}: FAILED (${run.signal ? `signal ${run.signal}` : `exit ${run.status}`}) after ${seconds}s\n`);
  }
}

const total = ((Date.now() - startedAt) / 1000).toFixed(1);
process.stdout.write(`\n${picked.length - failed.length}/${picked.length} suites passed in ${total}s\n`);
if (failed.length) {
  // GitHub reads these workflow commands and turns them into check annotations, so a red job
  // names the suites and the assertion that failed in the run summary instead of leaving them
  // in the middle of a long log.
  if (process.env.GITHUB_ACTIONS) {
    for (const failure of failed) {
      const text = failure.tail ? `${failure.name}: ${failure.tail}` : failure.name;
      process.stdout.write(`::error title=Failed suite::${workflowText(text)}\n`);
    }
  }
  process.stdout.write(`failed: ${failed.map((failure) => failure.name).join(", ")}\n`);
  process.exit(1);
}
