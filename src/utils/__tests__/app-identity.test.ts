import { afterEach, describe, expect, it } from "vitest";
import { getApplicationName, setApplicationVersion } from "../app-identity.js";

describe("getApplicationName", () => {
  afterEach(() => setApplicationVersion(undefined));

  it("is the bare name until the version is known", () => {
    expect(getApplicationName()).toBe("dbhub");
  });

  it("carries the version once set", () => {
    setApplicationVersion("2.5.0");
    expect(getApplicationName()).toBe("dbhub/2.5.0");
  });
});
