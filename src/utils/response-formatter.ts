import { jsonInteger } from "./json-numbers.js";

function replaceValue(this: Record<string, unknown>, key: string, value: unknown): unknown {
  if (typeof value === "bigint") return jsonInteger(value);
  // JSON.stringify would turn these into null, indistinguishable from SQL NULL.
  if (typeof value === "number" && !Number.isFinite(value)) return String(value);
  if (typeof value === "object" && value !== null) {
    // Buffer.toJSON has already run. Check the original so a JSON document
    // shaped like { type: "Buffer", data: [...] } stays a document.
    const raw = this[key];
    if (raw instanceof Uint8Array) {
      return "0x" + Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("hex");
    }
  }
  return value;
}

function jsonContent(body: unknown) {
  return [
    {
      type: "text" as const,
      text: JSON.stringify(body, replaceValue, 2),
      mimeType: "application/json",
    },
  ];
}

export function createToolErrorResponse(error: string, code = "ERROR", details?: unknown) {
  return {
    content: jsonContent({ success: false, error, code, ...(details ? { details } : {}) }),
    isError: true,
  };
}

export function createToolSuccessResponse(data: unknown, meta: Record<string, unknown> = {}) {
  return {
    content: jsonContent({ success: true, data, ...(Object.keys(meta).length ? { meta } : {}) }),
  };
}
