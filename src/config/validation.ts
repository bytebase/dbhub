export type Table = Record<string, unknown>;

export const isTable = (value: unknown): value is Table =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);

/** `[[iam]] entry 2`: the section and the entry's place in it. */
export const entryLabel = (section: string, index: number): string => `[[${section}]] entry ${index + 1}`;

/** The entries of a section, each checked to be a table. An absent section has none. */
export function readSection(value: unknown, section: string, prefix = ""): Table[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error(`${prefix}'${section}' must be an array of tables. Write each entry under a [[${section}]] header.`);
  }
  value.forEach((entry, index) => {
    if (!isTable(entry)) {
      throw new Error(`${prefix}${entryLabel(section, index)} must be a table.`);
    }
  });
  return value as Table[];
}

export function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}
