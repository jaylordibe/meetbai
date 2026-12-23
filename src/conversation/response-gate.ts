/**
 * Decides, in code, whether something said in the room may lead to a response.
 *
 * respond            clearly addressed to the agent
 * ask_if_addressed   ambiguous: the voice model is asked yes or no, and no answer means silence
 * object             someone refuses recording or processing: stop, leave, delete the transcript
 * ask_if_objection   sounds like a refusal but was not said to the agent
 * dismiss            the agent is asked to leave
 * ignore             ordinary conversation: no model is asked anything
 */
export type TurnIntent = 'respond' | 'ask_if_addressed' | 'object' | 'ask_if_objection' | 'dismiss' | 'ignore';

const SALUTATION = /(?:^|[\s,])(?:hey|hi|hello)[\s,]+$/;
const LEAD_IN = String.raw`(?:(?:hey|hi|hello|ok|okay|so|and|thanks|thank you|sorry)[\s,]+)`;
const REQUEST_START =
  /^(?:(?:what|what's|whats|who|who's|when|where|why|which|how|please|tell|give|show|list|summari[sz]e|remind|check|find|look|explain|repeat|read)\b|(?:can|could|would|will|do|did|does|are|have)\s+(?:you|we|i|they|he|she|there|anyone|someone)\b)/;
const POLITE = /^(?:(?:please|can you|could you|would you|will you|i want you to|i need you to|you can)\s+)*/;
const REFUSAL_VERB = '(?:record|recording|transcribe|transcribing|listen|listening|process|processing)';
const REFUSAL = new RegExp(
  String.raw`(?:(?:stop|quit)\s+(?:the\s+)?${REFUSAL_VERB}\b|(?:do not|don't|dont)\s+(?:record|transcribe|process|listen)\b` +
    String.raw`|(?:do not|don't|dont)\s+consent\b|(?:do not|don't|dont)\s+agree\s+to\b.*\b(?:record|transcrib|process|listen)|(?:do not|don't|dont)\s+want\s+(?:to\s+be|you)\b.*\b(?:record|transcrib|process|listen)` +
    String.raw`|\bi\s+object\b(?!\s+to\b)|\bobject\s+to\b.*\b(?:record|transcrib|process|listen))`,
);
/** May be about the recording or about what was just said, which only the context tells. */
const POSSIBLE_REFUSAL = /\b(?:i object|(?:do not|don't|dont) agree) to\b/;
/** A refusal is about this meeting only when nothing else follows it: "don't record that as a decision" is not one. */
const THIS_MEETING =
  String.raw`(?:[\s,]+(?:to\s+)?(?:me|us|it|here|now|right now|immediately|please|anymore|any more|any of this|everything|anything` +
  String.raw`|(?:this|the|our)(?:\s+(?:meeting|call|conversation|discussion|session))?|that\s+(?:meeting|call|conversation|discussion|session)|and\s+(?:leave|go|delete|get out)\b.*))*\s*`;
/** Only the announced words may be followed by a reason. "Don't listen to me, I was joking" is not an objection. */
const DIRECT_REFUSAL = new RegExp(
  String.raw`^(?:(?:i\s+)?(?:${REFUSAL.source})\w*${THIS_MEETING}(?:$|[.!?;])|(?:stop|quit)\s+(?:the\s+)?${REFUSAL_VERB}${THIS_MEETING}(?:,|\s[-–—]))`,
);
const LEAVE =
  /^(?:leave|exit|hang up|drop off|go away|get out|disconnect)(?:\s+(?:now|us|the|this|our|call|meeting|room|please))*$/;

export class ResponseGate {
  private readonly names: string;

  constructor(agentNames: string[]) {
    this.names = agentNames.map((name) => escapePattern(simplify(name))).filter(Boolean).join('|');
  }

  evaluate(text: string, isPossibleFollowUp: boolean): TurnIntent {
    const spoken = simplify(text);
    if (spoken === '') return 'ignore';
    const mentioned = new RegExp(String.raw`(?:^|[^\p{L}\p{N}])(?:${this.names})(?=$|[^\p{L}\p{N}])`, 'u').test(spoken);
    const request = this.requestTo(spoken);

    if (request !== undefined) {
      const wish = request.replace(POLITE, '').replace(/[.!?,\s]+$/, '');
      if (DIRECT_REFUSAL.test(wish)) return 'object';
      if (LEAVE.test(wish)) return 'dismiss';
    }
    if (REFUSAL.test(spoken) || POSSIBLE_REFUSAL.test(spoken)) return 'ask_if_objection';
    if (request !== undefined) return 'respond';
    if (mentioned || isPossibleFollowUp) return 'ask_if_addressed';
    return 'ignore';
  }

  /** What was asked of the agent, or undefined when it was not plainly spoken to. */
  private requestTo(spoken: string): string | undefined {
    // The name as people type it: "@Aria", or the full display name "Aria (AI)".
    const name = String.raw`@?(?:${this.names})(?:\s*\(ai\))?`;
    const opening = new RegExp(String.raw`^(${LEAD_IN}*)${name}(?=$|[^\p{L}\p{N}])(\s*[,:;.!?-]*)\s*(.*)$`, 'u').exec(spoken);
    if (opening !== null) {
      const [, leadIn = '', separator = '', request = ''] = opening;
      if (request.startsWith("'")) return undefined;
      // "Aria, …", "hey Aria …" and "Aria what …" speak to the agent; "so Aria said …" speaks about it.
      const isDirect =
        SALUTATION.test(leadIn) ||
        (separator.trim() !== '' && (leadIn === '' || request !== '' || separator.includes('?'))) ||
        REQUEST_START.test(request) ||
        LEAVE.test(request) ||
        isRefusal(request);
      return isDirect ? request : undefined;
    }
    const closing = new RegExp(String.raw`^(.*?\S)(\s*,)?\s*${name}\s*[.!?]*$`, 'u').exec(spoken);
    const [, request, comma] = closing ?? [];
    return request !== undefined && (comma !== undefined || isRefusal(request)) ? request : undefined;
  }
}

const isRefusal = (request: string) => DIRECT_REFUSAL.test(request.replace(POLITE, ''));

function simplify(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ').trim();
}

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
