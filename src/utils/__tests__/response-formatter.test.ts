import { describe, expect, it } from "vitest";
import { createToolErrorResponse, createToolSuccessResponse } from "../response-formatter.js";

describe("tool response JSON", () => {
  it("keeps success and error payloads compact without stripping whitespace in strings", () => {
    const rows = [{ text: "a  b\nc" }];
    const success = createToolSuccessResponse({ rows });
    const failure = createToolErrorResponse("bad  value");
    expect(success.content[0].text).toBe(JSON.stringify({ success: true, data: { rows } }));
    expect(failure.content[0].text).toBe(JSON.stringify({ success: false, error: "bad  value", code: "ERROR" }));
  });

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

  it("encodes only the visible bytes of buffers and typed arrays, even in nested rows", () => {
    const bytes = new Uint8Array([1, 0, 255, 72, 2]);
    const document = { type: "Buffer", data: [0, 255, 72] };
    const row = {
      slices: [Buffer.from(bytes).subarray(1, 4), bytes.subarray(1, 4)],
      empty: Buffer.alloc(0),
      text: Buffer.from("Hello"),
      document,
      numbers: document.data,
    };
    const { content } = createToolSuccessResponse([row]);
    expect(JSON.parse(content[0].text).data).toEqual([{
      slices: ["0x00ff48", "0x00ff48"],
      empty: "0x",
      text: "0x48656c6c6f",
      document,
      numbers: document.data,
    }]);
  });

  it("writes two hex digits per byte for large values", () => {
    const { content } = createToolSuccessResponse(Buffer.alloc(65536, 0xab));
    expect(JSON.parse(content[0].text).data).toBe("0x" + "ab".repeat(65536));
  });
});
