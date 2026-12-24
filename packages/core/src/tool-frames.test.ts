import { describe, expect, it } from "vitest";
import { clearToolFrames, isToolFrame, noteToolFrame, toolFrameCount } from "./tool-frames.js";

describe("tool frames", () => {
  it("recognises M365's Action3P invocation message and nothing else", () => {
    expect(isToolFrame({ contentType: "Action3P", messageId: "m1" })).toBe(true);
    expect(isToolFrame({ contentType: "EarlyProgress" })).toBe(false);
    expect(isToolFrame(null)).toBe(false);
  });

  it("counts each invocation once per conversation, however often M365 updates it", () => {
    expect(noteToolFrame("cid-a", "m1")).toBe(true);
    expect(noteToolFrame("cid-a", "m1")).toBe(false);
    noteToolFrame("cid-a", "m2");
    noteToolFrame("cid-b", "m1");
    expect(toolFrameCount("cid-a")).toBe(2);
    expect(toolFrameCount("cid-b")).toBe(1);
    clearToolFrames("cid-a");
    expect(toolFrameCount("cid-a")).toBe(0);
    clearToolFrames("cid-b");
  });
});
