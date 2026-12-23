import { describe, expect, it } from "vitest";
import { toolProfileOf } from "./tool-profile.js";

const fn = (name: string, parameters: unknown, description = `${name} tool`) => ({ type: "function", function: { name, description, parameters } });
const readSchema = { type: "object", properties: { path: { type: "string" } }, required: ["path"] };
const bashSchema = { type: "object", properties: { command: { type: "string" } }, required: ["command"] };

describe("toolProfileOf", () => {
  it("doesn't depend on tool order or schema key order", () => {
    const a = toolProfileOf([fn("read", readSchema), fn("bash", bashSchema)]);
    const reordered = { required: ["path"], properties: { path: { type: "string" } }, type: "object" };
    expect(a).toMatch(/^tp_[0-9a-f]{8}$/);
    expect(toolProfileOf([fn("bash", bashSchema), fn("read", reordered)])).toBe(a);
  });

  it("changes with a schema change or another tool name", () => {
    const a = toolProfileOf([fn("read", readSchema)]);
    const withLimit = { ...readSchema, properties: { ...readSchema.properties, limit: { type: "number" } } };
    expect(toolProfileOf([fn("read", withLimit)])).not.toBe(a);
    expect(toolProfileOf([fn("read_file", readSchema)])).not.toBe(a);
  });

  it("ignores tool descriptions but not a parameter named description", () => {
    const a = toolProfileOf([fn("read", readSchema, "Read a file")]);
    expect(toolProfileOf([fn("read", readSchema, "Reads one file from disk")])).toBe(a);
    const withParam = { ...readSchema, properties: { ...readSchema.properties, description: { type: "string" } } };
    expect(toolProfileOf([fn("read", withParam)])).not.toBe(a);
  });

  it("hashes the same tools alike in the Chat, Responses and Messages shapes", () => {
    const chat = toolProfileOf([fn("read", readSchema)]);
    expect(toolProfileOf([{ name: "read", parameters: readSchema }])).toBe(chat);
    expect(toolProfileOf([{ name: "read", input_schema: readSchema }])).toBe(chat);
  });

  it("is null without a named tool", () => {
    expect(toolProfileOf([])).toBeNull();
    expect(toolProfileOf(undefined)).toBeNull();
    expect(toolProfileOf([{ function: {} }])).toBeNull();
  });
});
