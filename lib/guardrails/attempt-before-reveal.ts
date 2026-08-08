import type { Intent } from "@/lib/intent/classifier";
import type { Scaffold, ScaffoldContext, ScaffoldOutcome, ScaffoldState } from "./scaffold";

export const ATTEMPT_GATE_PROMPT =
  `Take a quick guess first, even if you are unsure: what do you think the answer might be, and why?`;

// A reply shorter than this is not a real attempt, so the gate holds. Low on
// purpose: the scaffold asks for a quick guess, not an essay.
const MIN_ATTEMPT_CHARS = 12;

export class AttemptBeforeReveal implements Scaffold {
  readonly name = "attempt_before_reveal";

  appliesTo(intent: Intent): boolean {
    return intent === "conceptual";
  }

  issuedGate(message: string): boolean {
    return message.trim() === ATTEMPT_GATE_PROMPT;
  }

  step(state: ScaffoldState, message: string, ctx: ScaffoldContext): ScaffoldOutcome {
    if (state === "ready") {
      return { state: "ready", promptToLearner: null, passThroughToLLM: true };
    }
    const hold: ScaffoldOutcome = {
      state: "awaiting_attempt",
      promptToLearner: ATTEMPT_GATE_PROMPT,
      passThroughToLLM: false,
    };
    // Whether the learner has already been asked is decided by the previous
    // turn, not by the length of what they just typed. A conceptual question is
    // a question however long it runs, so measuring its characters conflated
    // "asking" with "attempting": any real sentence cleared the old
    // 30-character floor and the gate never fired.
    //
    // Two ways to see "already asked", because the chat UI and headless callers
    // send different histories. The UI keeps a fired gate as render-only state
    // and never posts it back, so there the evidence is a learner turn that
    // drew no reply. Callers that do include the gate turn are matched on its
    // text. Without the first branch the gate re-fires forever in the UI.
    const alreadyAsked =
      ctx.heldPreviousTurn === true ||
      (ctx.previousAssistantMessage ? this.issuedGate(ctx.previousAssistantMessage) : false);
    if (!alreadyAsked) return hold;
    // This turn is the attempt. Hold only if it is too thin to be one.
    return message.trim().length < MIN_ATTEMPT_CHARS
      ? hold
      : { state: "ready", promptToLearner: null, passThroughToLLM: true };
  }
}
