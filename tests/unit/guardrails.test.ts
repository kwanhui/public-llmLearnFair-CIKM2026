import { describe, it, expect } from "vitest";
import { WriteApproachFirst } from "@/lib/guardrails/write-approach";
import {
  AttemptBeforeReveal,
  ATTEMPT_GATE_PROMPT,
} from "@/lib/guardrails/attempt-before-reveal";
import { ParaphraseBeforeProceed } from "@/lib/guardrails/paraphrase";
import { ScaffoldRunner } from "@/lib/guardrails/scaffold";

describe("WriteApproachFirst", () => {
  const scaffold = new WriteApproachFirst({ minChars: 80 });

  it("blocks short attempts on direct_answer intent", () => {
    const out = scaffold.step("awaiting_approach", "give me the answer", {
      intent: "direct_answer",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
    expect(out.promptToLearner).toContain("approach");
  });

  it("passes when learner writes a full approach", () => {
    const long =
      "I'd start by checking whether the regression assumes constant variance " +
      "and then look at the t-statistic against the standard error.";
    const out = scaffold.step("awaiting_approach", long, {
      intent: "direct_answer",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(true);
  });

  it("blocks a long but low-variety approach (anti-gaming)", () => {
    // 140 chars but only one distinct word: clears the length bar, not the
    // word-spread check.
    const filler = "answer ".repeat(20).trim();
    const out = scaffold.step("awaiting_approach", filler, {
      intent: "direct_answer",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
    expect(out.promptToLearner).toContain("your own words");
  });
});

describe("AttemptBeforeReveal", () => {
  const scaffold = new AttemptBeforeReveal();
  // The liquidity question from the paper's Scenario 2, 99 characters.
  const question =
    "Our company's current ratio dropped from 1.8 to 1.1 over a year. What does that mean for liquidity?";

  it("only applies to conceptual intent", () => {
    expect(scaffold.appliesTo("conceptual")).toBe(true);
    expect(scaffold.appliesTo("direct_answer")).toBe(false);
  });

  it("holds a full-length conceptual question", () => {
    const out = scaffold.step("awaiting_attempt", question, {
      intent: "conceptual",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
    expect(out.state).toBe("awaiting_attempt");
  });

  it("holds a short conceptual question too", () => {
    const out = scaffold.step("awaiting_attempt", "Why is low liquidity bad?", {
      intent: "conceptual",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
  });

  it("releases once the learner has answered the gate", () => {
    const out = scaffold.step("awaiting_attempt", "Harder to meet, because the ratio fell.", {
      intent: "conceptual",
      previousAssistantMessage: ATTEMPT_GATE_PROMPT,
      config: {},
    });
    expect(out.passThroughToLLM).toBe(true);
    expect(out.state).toBe("ready");
  });

  it("keeps holding when the attempt is too thin to be one", () => {
    const out = scaffold.step("awaiting_attempt", "idk", {
      intent: "conceptual",
      previousAssistantMessage: ATTEMPT_GATE_PROMPT,
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
  });

  // Regression: the chat UI keeps a fired gate as render-only state and never
  // posts it back as history, so the only evidence of "already asked" is a
  // learner turn that drew no reply. Matching on the gate text alone made the
  // gate re-fire forever in the real app while passing a hand-built history.
  it("releases on the transcript the chat UI actually posts", () => {
    const out = scaffold.step("awaiting_attempt", "Harder to meet, because the ratio fell.", {
      intent: "conceptual",
      // No previousAssistantMessage at all: the gate was never in the history.
      heldPreviousTurn: true,
      config: {},
    });
    expect(out.passThroughToLLM).toBe(true);
    expect(out.state).toBe("ready");
  });

  it("still holds the first turn when nothing was held before it", () => {
    const out = scaffold.step("awaiting_attempt", question, {
      intent: "conceptual",
      heldPreviousTurn: false,
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
  });

  it("holds a thin attempt even once the learner has been asked", () => {
    const out = scaffold.step("awaiting_attempt", "idk", {
      intent: "conceptual",
      heldPreviousTurn: true,
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
  });

  it("holds again after a real tutor answer, not treating it as the gate", () => {
    const out = scaffold.step("awaiting_attempt", question, {
      intent: "conceptual",
      previousAssistantMessage: "A ratio below 1.2 means short-term obligations are harder to cover.",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(false);
  });
});

describe("ScaffoldRunner follow-up selection", () => {
  const write = new WriteApproachFirst({ minChars: 160 });
  const attempt = new AttemptBeforeReveal();
  const paraphrase = new ParaphraseBeforeProceed({ minOverlapRatio: 0.3 });
  const runner = new ScaffoldRunner([write, attempt, paraphrase]);

  it("rotates to paraphrase after a real tutor answer", () => {
    const picked = runner.pickForFollowUp(
      "conceptual",
      "A current ratio below 1.2 means short-term obligations are harder to cover.",
    );
    expect(picked?.name).toBe("paraphrase_before_proceed");
  });

  it("stays on the holding scaffold so an attempt gate can release", () => {
    const picked = runner.pickForFollowUp("conceptual", ATTEMPT_GATE_PROMPT);
    expect(picked?.name).toBe("attempt_before_reveal");
  });

  it("does not gate a learner twice in a row on the write-approach path", () => {
    const gate = write.step("awaiting_approach", "Just write my summary", {
      intent: "direct_answer",
      config: {},
    });
    const picked = runner.pickForFollowUp("direct_answer", gate.promptToLearner!);
    expect(picked?.name).toBe("write_approach_first");
  });
});

describe("ParaphraseBeforeProceed", () => {
  const scaffold = new ParaphraseBeforeProceed({ minOverlapRatio: 0.3 });
  it("passes through when there is no previous assistant turn", () => {
    const out = scaffold.step("awaiting_paraphrase", "next question", {
      intent: "conceptual",
      config: {},
    });
    expect(out.passThroughToLLM).toBe(true);
  });
});
