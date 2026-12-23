export interface TranscriptExcerpt {
  title: string;
  /** Calendar day of the meeting, for resolving words such as "Friday". */
  date: string;
  passages: { number: number; speaker: string | null; text: string }[];
}

export interface FoundCommitment {
  description: string;
  owner: string | null;
  dueOn: string | null;
  /** The words that set the due date. */
  dueWords: string | null;
  passage: number;
  quote: string;
}

export interface FoundDecision {
  statement: string;
  passage: number;
  quote: string;
}

export interface FoundRecords {
  commitments: FoundCommitment[];
  decisions: FoundDecision[];
}

/** Suggests what a meeting committed to. Its output is checked against the text before anything is stored. */
export abstract class RecordExtractor {
  abstract extract(excerpt: TranscriptExcerpt): Promise<FoundRecords>;
}
