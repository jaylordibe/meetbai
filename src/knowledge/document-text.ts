import type { SourceKind } from '../database/schema.js';

export interface ParsedPassage {
  speaker: string | null;
  body: string;
}

const LONGEST_PASSAGE = 1_500;
const SPEAKER_LINE = /^([\p{L}][\p{L}\p{M}\p{N} .,'’()-]{0,59}):\s+(\S.*)$/u;
const CUE_TIMING = /^(?:\d+:)?\d{2}:\d{2}\.\d{3}\s+-->/;

/** Splits text into the pieces that are searched and cited. */
export function parseDocument(text: string, kind: SourceKind): ParsedPassage[] {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const passages = clean.startsWith('WEBVTT')
    ? parseCaptions(clean)
    : kind === 'meeting_transcript'
      ? parseTranscript(clean.split('\n'))
      : clean.split(/\n\s*\n/).map((paragraph) => ({ speaker: null, body: paragraph }));
  return passages
    .map((passage) => ({ ...passage, body: passage.body.replace(/\s+/g, ' ').trim() }))
    .flatMap((passage) => splitLong(passage.body).map((body) => ({ speaker: passage.speaker, body })))
    .filter((passage) => passage.body !== '');
}

function parseTranscript(lines: string[]): ParsedPassage[] {
  const passages: ParsedPassage[] = [];
  for (const line of lines) {
    const [, speaker, words] = SPEAKER_LINE.exec(line.trim()) ?? [];
    const last = passages.at(-1);
    if (speaker !== undefined && words !== undefined) passages.push({ speaker, body: words });
    else if (line.trim() === '') continue;
    else if (last === undefined) passages.push({ speaker: null, body: line });
    else last.body += ` ${line.trim()}`;
  }
  return passages;
}

function parseCaptions(text: string): ParsedPassage[] {
  const passages: ParsedPassage[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split('\n');
    const timing = lines.findIndex((line) => CUE_TIMING.test(line));
    if (timing === -1) continue;
    const cue = lines.slice(timing + 1).join(' ');
    const voice = /<v(?:\.[^\s>]*)?\s+([^>]+)>/.exec(cue)?.[1]?.trim();
    const words = cue.replace(/<[^>]*>/g, '').trim();
    const [, named, rest] = voice === undefined ? (SPEAKER_LINE.exec(words) ?? []) : [];
    const speaker = voice ?? named ?? null;
    const last = passages.at(-1);
    // Captions break sentences across cues; one person's consecutive cues are one passage.
    if (last !== undefined && last.speaker === speaker && last.body.length < LONGEST_PASSAGE / 2) last.body += ` ${rest ?? words}`;
    else passages.push({ speaker, body: rest ?? words });
  }
  return passages;
}

function splitLong(body: string): string[] {
  const parts: string[] = [];
  let rest = body;
  while (rest.length > LONGEST_PASSAGE) {
    const window = rest.slice(0, LONGEST_PASSAGE);
    const sentence = Math.max(window.lastIndexOf('. '), window.lastIndexOf('? '), window.lastIndexOf('! ')) + 1;
    const cut = sentence > LONGEST_PASSAGE / 2 ? sentence : Math.max(window.lastIndexOf(' '), 0) || LONGEST_PASSAGE;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  return [...parts, rest];
}
