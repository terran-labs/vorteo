import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { currentInstallArgs, readiness } from "./install-e2e.mjs";

const implicit = ["--yes", "--remote=local"];
const hostOnly = ["--yes", "--no-dev-container", "--remote=local"];

test("only the Host-only install names Dev, and none asks for it", () => {
  assert.deepEqual(currentInstallArgs("default"), implicit);
  assert.deepEqual(currentInstallArgs("wrap"), implicit);
  assert.deepEqual(currentInstallArgs("host-only"), hostOnly);
  assert.throws(() => currentInstallArgs("full"), /New installations have no Dev/);
});

for (const tag of [
  "release-26.11.103",
  "release-26.11.206",
  "release-26.12.1301",
  "release-26.12.2900",
  "release-26.12.3001",
]) {
  for (const [scenario, expected] of [
    ["full", implicit],
    ["host-only", hostOnly],
  ]) {
    test(`install-release passes the historical ${scenario} arguments to ${tag}`, (t) => {
      const dir = mkdtempSync(path.join(tmpdir(), "install-release-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      writeFileSync(
        path.join(dir, "install.sh"),
        [
          'mkdir -p "$HOME/vorteo/state"',
          'printf "%s\\n" "$VORTEO_VERSION" "$@" > "$HOME/vorteo/state/install.json"',
        ].join("\n"),
      );
      execFileSync(
        process.execPath,
        [path.join(import.meta.dirname, "install-e2e.mjs"), "install-release", tag, scenario],
        {
          env: {
            HOME: dir,
            PATH: process.env.PATH,
            VORTEO_E2E_OLD_SOURCE: dir,
            VORTEO_E2E_STATE: dir,
          },
        },
      );
      const recorded = JSON.parse(readFileSync(path.join(dir, "old-release.json"), "utf8"));
      assert.equal(recorded.journal, [tag, ...expected, ""].join("\n"));
    });
  }
}

test("full and wrap require a ready Dev alongside Host, and host-only rejects Dev", () => {
  const host = { kind: "host", ready: true };
  const dev = { kind: "dev", ready: true };
  for (const scenario of ["full", "wrap", "host-only"]) {
    const needsDev = scenario !== "host-only";
    const required = readiness(scenario, { environments: needsDev ? [host, dev] : [host] });
    assert.deepEqual(required.missing, []);
    assert.deepEqual(required.extra, []);
    assert.deepEqual(
      readiness(scenario, { environments: [host] }).missing,
      needsDev ? ["container"] : [],
    );
    assert.deepEqual(readiness(scenario, { environments: [dev] }).missing, ["host"]);
    assert.deepEqual(
      readiness(scenario, { environments: [host, dev] }).extra,
      needsDev ? [] : ["container"],
    );
  }
});
