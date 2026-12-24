import { describe, expect, it } from "vitest";
import { describeBuild, formatBuildVersion } from "./build-version";

const commit = "e553db56c0123456789abcdef0123456789abcde";

describe("build version", () => {
  it("adds the commit count, nothing on the release, and the commit when uncounted", () => {
    const version = "26.12.2300";
    expect(formatBuildVersion({ version, ahead: 39, commit })).toBe("v26.12.2300+39");
    expect(formatBuildVersion({ version, ahead: 0, commit })).toBe("v26.12.2300");
    // An uncounted build never borrows a number: it names its commit.
    expect(formatBuildVersion({ version, ahead: null, commit })).toBe("v26.12.2300 (e553db56c)");
    expect(formatBuildVersion({ version, ahead: -1, commit: null })).toBe("v26.12.2300");
    expect(describeBuild({ version, ahead: 1, commit })).toBe(
      "v26.12.2300, 1 commit after that release, commit e553db56c.",
    );
  });
});
