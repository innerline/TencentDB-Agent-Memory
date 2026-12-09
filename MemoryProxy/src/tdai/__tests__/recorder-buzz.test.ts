import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  MAX_RECORDED_BUZZ_EVENT_CHARS,
  MAX_RECORDED_USER_CHARS,
  __clearTurnUserMessagesForTests,
  extractLatestUserMessage,
  recallTurnUserMessage,
  rememberTurnUserMessage,
  userMessageFromRaw,
} from "../recorder.js";
import { extractBuzzEventQuery, extractUserQueryText, extractUserQueryWithSource } from "../../common/user-query-extractor.js";
import { log } from "../../report/log.js";

// The shape Buzz (the platform's relay) wakes an agent with — one user message whose
// boilerplate rides tagged blocks and whose words ride <buzz-event>. Lengths as measured
// on the Studio 2026-12-09: wrapper 39–58k characters, words a few hundred.
function buzzEvent(content: string, from = "OracleBrian (npub: npub1abc, hex: 9378e20d)", time = "2026-12-09T13:47:38+00:00"): string {
  return (
    `<buzz-event type="@mention">\n` +
    `Event ID: a170c97306dc31a14712d9244409594996614d92b8eb3be11c0925112527297e\n` +
    `Channel: Build Team (#6b75a143-951c-478d-afcc-96a85b76f66c)\n` +
    `Kind: 9\n` +
    `From: ${from}\n` +
    `Time: ${time}\n` +
    `Content: ${content}\n` +
    `Tags: [["h","6b75a143"]]\n` +
    `Parsed: mentions=[Claude, OpenCode]\n` +
    `</buzz-event>`
  );
}

function buzzWake(events: string, boilerplateChars = 40_000): string {
  const filler = "You are an agent operating inside Buzz. Follow the law. ".repeat(
    Math.ceil(boilerplateChars / 60),
  ).slice(0, boilerplateChars);
  return (
    `<base>\n${filler}\n</base>\n` +
    `<agent-instructions>\n${filler}\n</agent-instructions>\n` +
    `<team-instructions>\nThis is the team where OpenCode and ZCode are builders.\n</team-instructions>\n` +
    `<core-memory>\n${filler}\n</core-memory>\n` +
    `<context>\nScope: channel\nChannel: Build Team\n</context>\n` +
    events
  );
}

describe("Buzz wake-up messages — the words are recorded, the boilerplate is not (2026-12-09)", () => {
  let infoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    infoSpy = vi.spyOn(log, "info").mockImplementation(() => {});
  });
  afterEach(() => {
    infoSpy.mockRestore();
  });

  it("records only the event's words, with a one-line source, from a 40k-character wrapper", () => {
    const raw = buzzWake(buzzEvent("@Claude @OpenCode @Pi Where are we at. Need status report."));
    expect(raw.length).toBeGreaterThan(MAX_RECORDED_USER_CHARS);
    const row = extractLatestUserMessage([{ role: "user", content: raw }]);
    expect(row).toEqual({
      role: "user",
      content: "[Buzz — OracleBrian — 2026-12-09T13:47:38+00:00]\n@Claude @OpenCode @Pi Where are we at. Need status report.",
    });
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it("keeps multi-line words whole — the Content runs to the Tags line, not the first newline", () => {
    const words = "First line of the ask.\n\nSecond paragraph, still the ask.\n- a bullet";
    const row = extractLatestUserMessage([{ role: "user", content: buzzWake(buzzEvent(words)) }]);
    expect(row?.content.endsWith(words)).toBe(true);
    expect(row?.content).not.toContain("Tags:");
    expect(row?.content).not.toContain("Parsed:");
  });

  it("joins the events of a merged wake (several buzz-events inside a wrapper)", () => {
    const merged =
      `<new-message-arrived-while-you-were-working>\n<buzz-events>\n` +
      `${buzzEvent("First request.", "Hermes", "2026-12-09T14:00:00+00:00")}\n` +
      `${buzzEvent("Newer request.", "OracleBrian", "2026-12-09T14:05:00+00:00")}\n` +
      `</buzz-events>\n</new-message-arrived-while-you-were-working>`;
    const row = extractLatestUserMessage([{ role: "user", content: buzzWake(merged) }]);
    expect(row?.content).toBe(
      "[Buzz — Hermes — 2026-12-09T14:00:00+00:00]\nFirst request.\n\n---\n\n[Buzz — OracleBrian — 2026-12-09T14:05:00+00:00]\nNewer request.",
    );
  });

  it("a long relay post (an agent's report) is recorded under the relay cap; the same length without an event is still refused", () => {
    const report = "Status line. ".repeat(600); // 7,800 chars — over the typed-query cap
    expect(report.length).toBeGreaterThan(MAX_RECORDED_USER_CHARS);
    const viaBuzz = extractLatestUserMessage([{ role: "user", content: buzzWake(buzzEvent(report)) }]);
    expect(viaBuzz?.content).toContain(report.trim());

    infoSpy.mockClear();
    const plain = extractLatestUserMessage([{ role: "user", content: report }]);
    expect(plain).toBeNull();
    expect(infoSpy).toHaveBeenCalledTimes(1);
  });

  it("the relay cap still refuses a raw dump inside an event", () => {
    const dump = "x".repeat(MAX_RECORDED_BUZZ_EVENT_CHARS + 1);
    const row = extractLatestUserMessage([{ role: "user", content: buzzWake(buzzEvent(dump)) }]);
    expect(row).toBeNull();
    expect(infoSpy).toHaveBeenCalledWith(
      "tdai-recorder:skip-oversize-user",
      expect.objectContaining({ len: expect.any(Number), cap: MAX_RECORDED_BUZZ_EVENT_CHARS }),
    );
    expect(infoSpy.mock.calls[0]?.[1]).toMatchObject({ len: expect.any(Number) });
    const loggedLen = (infoSpy.mock.calls[0]?.[1] as { len: number }).len;
    expect(loggedLen).toBeGreaterThan(MAX_RECORDED_BUZZ_EVENT_CHARS);
  });

  it("the shared extractor agrees: a Buzz message yields the event words, not the wrapper", () => {
    const raw = buzzWake(buzzEvent("Plain words."));
    expect(extractBuzzEventQuery(raw)).toBe("[Buzz — OracleBrian — 2026-12-09T13:47:38+00:00]\nPlain words.");
    expect(extractUserQueryText(raw)).toBe(extractBuzzEventQuery(raw));
    expect(extractBuzzEventQuery("<base>no event here</base>")).toBeNull();
    expect(extractUserQueryWithSource(raw)).toEqual({ text: extractBuzzEventQuery(raw), fromBuzzEvent: true });
    expect(extractUserQueryWithSource("just a typed question")).toEqual({ text: "just a typed question", fromBuzzEvent: false });
    // the artifact check outranks the relay rule: a title request wrapping an event is nothing
    const titleWrappingEvent = `Here is the first message of the conversation:\n\n<message>\n${raw}\n</message>\n\nReply with only the title.`;
    expect(extractUserQueryWithSource(titleWrappingEvent)).toEqual({ text: "", fromBuzzEvent: false });
  });

  it("OpenCode's title-generation request is never a turn — no row, no skip log", () => {
    const title = `Here is the first message of the conversation:\n\n<message>\n${buzzWake(buzzEvent("some ask"))}\n</message>\n\nReply with only the title.`;
    expect(extractLatestUserMessage([{ role: "user", content: title }])).toBeNull();
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it("an event without words yields nothing", () => {
    const empty = `<buzz-event type="x">\nFrom: Someone\nContent: \nTags: []\n</buzz-event>`;
    expect(extractBuzzEventQuery(empty)).toBeNull();
  });
});

describe("the OpenCode arm holds a turn's user message from its first call to its final call", () => {
  beforeEach(() => {
    __clearTurnUserMessagesForTests();
  });

  it("hands the first call's message to the later calls of the same session", () => {
    const first = userMessageFromRaw(buzzWake(buzzEvent("Fix the recorder.")));
    rememberTurnUserMessage("ses-one", first);
    expect(recallTurnUserMessage("ses-one")).toEqual(first);
    expect(recallTurnUserMessage("ses-other")).toBeNull();
  });

  it("a new turn's first call overwrites; a first call with nothing clears the slot", () => {
    rememberTurnUserMessage("ses-one", { role: "user", content: "first turn" });
    rememberTurnUserMessage("ses-one", { role: "user", content: "second turn" });
    expect(recallTurnUserMessage("ses-one")?.content).toBe("second turn");

    rememberTurnUserMessage("ses-one", null);
    expect(recallTurnUserMessage("ses-one")).toBeNull();
  });

  it("forgets a held message after two hours", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-09T14:00:00Z"));
      rememberTurnUserMessage("ses-one", { role: "user", content: "held" });
      vi.setSystemTime(new Date("2026-12-09T15:59:59Z"));
      expect(recallTurnUserMessage("ses-one")?.content).toBe("held");
      vi.setSystemTime(new Date("2026-12-09T16:00:01Z"));
      expect(recallTurnUserMessage("ses-one")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is bounded: the oldest session is dropped past the cap", () => {
    for (let i = 0; i < 501; i++) rememberTurnUserMessage(`ses-${i}`, { role: "user", content: `turn ${i}` });
    expect(recallTurnUserMessage("ses-0")).toBeNull();
    expect(recallTurnUserMessage("ses-500")?.content).toBe("turn 500");
  });
});
