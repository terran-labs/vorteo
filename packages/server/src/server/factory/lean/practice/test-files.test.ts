import { expect, it } from "vitest";
import { existingTestsTouched } from "./test-files.js";

it.each([
  { status: "modified", path: "src/login.test.ts", touched: true },
  { status: "removed", path: "app/e2e/login.ts", touched: true },
  { status: "modified", path: "src/__snapshots__/login.test.ts.snap", touched: true },
  { status: "modified", path: "packages/app/playwright.config.ts", touched: true },
  { status: "modified", path: ".github/tests/run.sh", touched: true },
  { status: "renamed", path: "src/login.old.ts", from: "src/login.spec.ts", touched: true },
  { status: "renamed", path: "tests/login.ts", from: "src/login.ts", touched: true },
  { status: null, path: "src/login.test.ts", touched: true },
  { status: "added", path: "src/login.test.ts", touched: false },
  { status: "copied", path: "src/b.test.ts", from: "src/a.test.ts", touched: false },
  { status: "modified", path: "src/login.ts", touched: false },
  { status: "modified", path: "src/latest.config.ts", touched: false },
  { status: "modified", path: "src/testing/contest.ts", touched: false },
])("$status $path touches an existing test: $touched", ({ status, path, from, touched }) => {
  const previousPath = from ?? null;
  const expected = touched ? [previousPath ?? path] : [];
  expect(existingTestsTouched([{ path, previousPath, status }])).toEqual(expected);
});
