import { type FoundRecords, RecordExtractor, type TranscriptExcerpt } from '../record-extractor.js';

/** Recognizes "I will …" and "We decided …". Enough to exercise the rest of the system offline. */
export class SimulatedExtractor extends RecordExtractor {
  extract(excerpt: TranscriptExcerpt): Promise<FoundRecords> {
    const found: FoundRecords = { commitments: [], decisions: [] };
    for (const { number, speaker, text } of excerpt.passages) {
      const commitment = /\bI(?:'ll| will) ([^.?!]+?)(?: by (\d{4}-\d{2}-\d{2}))?(?=[.?!]|$)/.exec(text);
      if (commitment !== null) {
        const [quote, description = '', due = null] = commitment;
        found.commitments.push({ description, owner: speaker, dueOn: due, dueWords: due, passage: number, quote });
      }
      const decision = /\bWe (?:decided|agreed) (?:to |that )?([^.?!]+)/i.exec(text);
      if (decision !== null) found.decisions.push({ statement: decision[1] ?? '', passage: number, quote: decision[0] });
    }
    return Promise.resolve(found);
  }
}
