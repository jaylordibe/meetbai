interface Interval {
  displayName: string;
  from: number;
  until: number | undefined;
}

const KEPT_MILLISECONDS = 10 * 60_000;

/**
 * Matches a transcribed turn to whoever the meeting platform showed as speaking. The result is a
 * display name inferred from timing: useful as a hint, never proof of who spoke.
 */
export class SpeakerTimeline {
  private readonly intervals = new Map<string, Interval[]>();

  record(participantId: string, displayName: string, speaking: boolean, at: Date): void {
    const history = this.intervals.get(participantId) ?? [];
    const last = history.at(-1);
    if (speaking) {
      if (last === undefined || last.until !== undefined) history.push({ displayName, from: at.getTime(), until: undefined });
    } else if (last !== undefined && last.until === undefined) {
      last.until = at.getTime();
    }
    const oldest = at.getTime() - KEPT_MILLISECONDS;
    this.intervals.set(participantId, history.filter((interval) => (interval.until ?? Infinity) > oldest));
  }

  /** Undefined when nobody, or no single person, clearly held the floor. */
  speakerDuring(startedAt: Date, endedAt: Date): string | undefined {
    const overlaps = [...this.intervals.values()]
      .map((history) => ({
        displayName: history.at(-1)?.displayName ?? '',
        milliseconds: history.reduce((total, interval) => {
          const from = Math.max(interval.from, startedAt.getTime());
          const until = Math.min(interval.until ?? endedAt.getTime(), endedAt.getTime());
          return total + Math.max(0, until - from);
        }, 0),
      }))
      .filter((overlap) => overlap.milliseconds > 0)
      .sort((first, second) => second.milliseconds - first.milliseconds);
    const [longest, next] = overlaps;
    if (longest === undefined) return undefined;
    if (next !== undefined && next.milliseconds > longest.milliseconds / 2) return undefined;
    return longest.displayName;
  }
}
