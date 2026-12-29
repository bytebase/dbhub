import { describe, expect, it } from "vitest";
import { createToolErrorResponse, createToolSuccessResponse } from "../response-formatter.js";

describe("tool response JSON", () => {
  it("preserves exact integers and distinguishes non-finite numbers from null", () => {
    const rows = [
      { id: 2033735037361704962n, count: 42n, name: "test", active: true },
      { values: [0n, -100n, NaN, Infinity, -Infinity, null] },
    ];
    const { content } = createToolSuccessResponse({ rows }, { total: 2n });
    expect(JSON.parse(content[0].text)).toEqual({
      success: true,
      data: {
        rows: [
          { id: "2033735037361704962", count: 42, name: "test", active: true },
          { values: [0, -100, "NaN", "Infinity", "-Infinity", null] },
        ],
      },
      meta: { total: 2 },
    });
  });

  it("uses the same conversion for error details", () => {
    const response = createToolErrorResponse("failed", "QUERY_ERROR", { id: -9007199254740993n });
    expect(response.isError).toBe(true);
    expect(JSON.parse(response.content[0].text)).toEqual({
      success: false,
      error: "failed",
      code: "QUERY_ERROR",
      details: { id: "-9007199254740993" },
    });
  });

  it("encodes only binary values as hex, respecting the byte range", () => {
    const bytes = new Uint8Array([0, 72, 101, 108, 108, 111, 0]).subarray(1, 6);
    const document = { type: "Buffer", data: [1, 2] };
    const { content } = createToolSuccessResponse([
      Buffer.from("Hello"),
      bytes,
      Buffer.alloc(0),
      document,
      [1, 2],
    ]);
    expect(JSON.parse(content[0].text)).toEqual({
      success: true,
      data: ["0x48656c6c6f", "0x48656c6c6f", "0x", document, [1, 2]],
    });
  });

  it("keeps binary output proportional to its size", () => {
    const { content } = createToolSuccessResponse(Buffer.alloc(65536, 0xab));
    expect(content[0].text.length).toBeLessThan(2 * 65536 + 200);
  });
});
