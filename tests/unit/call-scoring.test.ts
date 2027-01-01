import { describe, expect, it } from "vitest";
import { MIN_TRANSCRIPT_WORDS, scoringUserMessage, transcriptWordCount, type ScoringTranscriptLine } from "@/lib/call-scoring";
import { AI_MODEL_CALL_SCORING, aiModelFromEnv } from "@/lib/ai-models";

/**
 * Unit 4.6, AI call scoring (docs/done/call-scoring.md), and unit 3.37
 * (docs/done/ai-models.md): what leaves the CRM for Anthropic. call-scoring.md
 * rule 3: only that call's transcript and the script go out. How 4.6 keeps the
 * lead's details out of that transcript (the redaction ai-models.md rule 4
 * says must not change; src/lib/call-scoring.ts `redactForScoring`): the
 * lead's phone numbers, email addresses, organization and contact names are
 * replaced before it is sent, and any other written phone number or email
 * address too. ai-models.md rule 1: scoring uses Claude Haiku 5.5.
 */

const line = (speaker: number, text: string, start: number): ScoringTranscriptLine => ({ speaker, text, start, end: start + 4 });

const lead = {
  contactNames: ["Maria Lopez", "Dana Whitfield"],
  organizationName: "Crescent Food Bank",
  phones: ["+16095550142", "7325550111"],
  emails: ["maria.lopez@crescentfood.org"],
};

describe("what call scoring sends (call-scoring.md rule 3)", () => {
  it("replaces the lead's numbers, addresses and names, and any other spoken number or address, and keeps the rest", () => {
    const { text, lines, truncated } = scoringUserMessage({
      transcript: [
        line(0, "Hi, is this Maria Lopez at Crescent Food Bank? This is Sam from ProperlyPR.", 0),
        line(1, "Yes. Call me on (609) 555-0142 or 732.555.0111, or email maria.lopez@crescentfood.org.", 5),
        line(1, "Dana Whitfield decides; her cell is 201-555-0199 and she is dana@example.net.", 10),
        line(0, "Great, I will send the spring food drive case studies to both of you.", 15),
      ],
      questions: [{ id: "q1", text: "Who decides on the budget?" }],
      objectionNames: ["Price"],
      leadNames: lead,
    });
    expect(lines).toBe(4);
    expect(truncated).toBe(false);
    for (const leaked of ["Maria Lopez", "Crescent Food Bank", "Dana Whitfield", "555-0142", "555.0111", "555-0199", "crescentfood.org", "dana@example.net"]) {
      expect(text).not.toContain(leaked);
    }
    expect(text.replace(/\D/g, "")).not.toMatch(/6095550142|7325550111|2015550199/);
    expect(text).not.toMatch(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
    expect(text).toContain("[phone number]");
    expect(text).toContain("[email address]");
    expect(text).toContain("[organization]");
    expect(text).toContain("[contact name]");
    // The call itself and the script still go: the words that aren't contact details, the questions, the objection names.
    expect(text).toContain("spring food drive case studies");
    expect(text).toContain('<question id="q1">Who decides on the budget?</question>');
    expect(text).toContain("<objection>Price</objection>");
  });

  it("counts a transcript's words, which decide whether a call is long enough to send", () => {
    expect(MIN_TRANSCRIPT_WORDS).toBeGreaterThan(0);
    expect(transcriptWordCount([{ text: "  one two  three " }, { text: "" }, { text: "four" }])).toBe(4);
  });
});

describe("the scoring model (ai-models.md rule 1)", () => {
  it("is Claude Haiku 5.5 unless AI_MODEL_CALL_SCORING overrides it (ai-models.md rule 3)", () => {
    expect(process.env.AI_MODEL_CALL_SCORING ?? "").toBe("");
    expect(AI_MODEL_CALL_SCORING).toBe("claude-haiku-5-5");
    expect(aiModelFromEnv("AI_MODEL_CALL_SCORING", {})).toBe("claude-haiku-5-5");
    expect(aiModelFromEnv("AI_MODEL_CALL_SCORING", { AI_MODEL_CALL_SCORING: "   " })).toBe("claude-haiku-5-5");
    expect(aiModelFromEnv("AI_MODEL_CALL_SCORING", { AI_MODEL_CALL_SCORING: " claude-opus-5-5 " })).toBe("claude-opus-5-5");
    // The drafts' variable doesn't change scoring's model.
    expect(aiModelFromEnv("AI_MODEL_CALL_SCORING", { AI_MODEL_DRAFTS: "claude-haiku-5-5-x" })).toBe("claude-haiku-5-5");
  });
});
