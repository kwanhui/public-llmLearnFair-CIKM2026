import type { Intent } from "@/lib/intent/classifier";

export type ScaffoldState =
  | "awaiting_approach"
  | "awaiting_paraphrase"
  | "awaiting_attempt"
  | "ready";

export interface ScaffoldOutcome {
  state: ScaffoldState;
  promptToLearner: string | null;
  passThroughToLLM: boolean;
}

export interface Scaffold {
  readonly name: string;
  appliesTo(intent: Intent): boolean;
  step(state: ScaffoldState, message: string, context: ScaffoldContext): ScaffoldOutcome;
  /** True when `message` is one of this scaffold's own gate prompts. Lets the
   *  runner tell "the tutor is holding this learner" apart from "the tutor
   *  answered", which read identically from the message role alone. */
  issuedGate?(message: string): boolean;
}

export interface ScaffoldContext {
  previousAssistantMessage?: string;
  /** True when the learner's previous turn drew no assistant reply, which is
   *  how a fired gate looks from the server. The chat UI keeps a gate as
   *  render-only state and never posts it back as history, so the gate text
   *  cannot be used to tell "already asked" from "asking now". */
  heldPreviousTurn?: boolean;
  intent: Intent;
  config: Record<string, unknown>;
}

export class ScaffoldRunner {
  constructor(private readonly scaffolds: readonly Scaffold[]) {}

  pickFor(intent: Intent): Scaffold | undefined {
    return this.scaffolds.find((s) => s.appliesTo(intent));
  }

  /** On turns where the tutor has already responded, prefer the Paraphrase scaffold
   *  so all three SRL phases (Forethought → Performance → Reflection) get a chance
   *  to fire across a conversation, rather than the same first-match scaffold repeating.
   *
   *  Exception: when the previous tutor turn was itself a gate, this turn is the
   *  learner satisfying that gate. Rotating phases there would hold them a second
   *  time, on a scaffold whose precondition has not happened yet, so the scaffold
   *  that is holding keeps the turn and gets the chance to release. */
  pickForFollowUp(intent: Intent, previousAssistantMessage?: string): Scaffold | undefined {
    if (previousAssistantMessage) {
      const holding = this.scaffolds.find((s) => s.issuedGate?.(previousAssistantMessage));
      if (holding) return holding;
    }
    const paraphrase = this.scaffolds.find(
      (s) => s.name === "paraphrase_before_proceed" && s.appliesTo(intent),
    );
    return paraphrase ?? this.pickFor(intent);
  }
}
