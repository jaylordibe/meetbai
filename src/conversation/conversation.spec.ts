import { pino } from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AudienceDecision } from '../authorization/audience.js';
import { SimulatedRoom } from '../transport/simulated/simulated-room.js';
import type { ToolCall, VoiceSessionConfiguration, VoiceSessionEvents } from '../voice/voice-provider.js';
import { VoiceProvider, type VoiceSession } from '../voice/voice-provider.js';
import { Conversation, type ConversationHost } from './conversation.js';
import { ResponseGate } from './response-gate.js';

/** Records what the application asked of the voice model; the test decides what comes back. */
class ScriptedSession implements VoiceSession {
  readonly calls: string[] = [];
  readonly toolResults: string[] = [];
  heardAudio = 0;
  isClosed = false;
  judgement: () => Promise<boolean> = () => Promise.resolve(false);

  constructor(
    readonly configuration: VoiceSessionConfiguration,
    readonly events: VoiceSessionEvents,
  ) {}

  hear() {
    this.heardAudio += 1;
  }
  respond() {
    this.calls.push('respond');
  }
  speakExactly(text: string) {
    this.calls.push(`speak:${text}`);
  }
  judge(question: string) {
    this.calls.push(question.includes('LAST LINE: ') ? 'judge:addressed' : 'judge:objection');
    return this.judgement();
  }
  addToolResults(results: { output: string }[]) {
    this.toolResults.push(...results.map((result) => result.output));
  }
  cancelResponse() {
    this.calls.push('cancel');
  }
  truncateUnheard(heardMilliseconds: number) {
    this.calls.push(`truncate:${heardMilliseconds}`);
  }
  markHeard() {
    this.calls.push('heard');
  }
  close() {
    this.isClosed = true;
  }

  count(call: string) {
    return this.calls.filter((entry) => entry === call).length;
  }
  hearPerson(text: string) {
    this.events.turnStarted();
    this.events.turnFinished({ text, startedAt: new Date(), endedAt: new Date() });
  }
  say(text: string) {
    this.events.speech(Buffer.from(text));
  }
  finish(text: string, toolCalls: ToolCall[] = []) {
    this.events.responseFinished({ status: 'completed', text, toolCalls });
  }
}

class ScriptedVoice extends VoiceProvider {
  readonly processorName = 'Test Processor';
  readonly sessions: ScriptedSession[] = [];
  failures = 0;
  beforeConnected: () => Promise<void> = () => Promise.resolve();

  async connect(configuration: VoiceSessionConfiguration, events: VoiceSessionEvents) {
    await this.beforeConnected();
    if (this.failures > 0) {
      this.failures -= 1;
      throw new Error('unavailable');
    }
    const session = new ScriptedSession(configuration, events);
    this.sessions.push(session);
    return session;
  }

  get current() {
    return this.sessions.at(-1) as ScriptedSession;
  }
}

const settle = async () => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

function createMeeting(options: { introduced?: boolean; retentionDays?: number } = {}) {
  const voice = new ScriptedVoice();
  const room = new SimulatedRoom();
  room.holdsPlayback = true;
  const state = {
    version: '1',
    audience: { cleared: true } as AudienceDecision,
    present: ['Dana'],
    chat: [] as string[],
    recorded: [] as string[],
    health: [] as string[],
    responsesLeft: 100,
    introduced: options.introduced ?? true,
    forgotten: 0,
    leaveRequests: 0,
    tool: () => Promise.resolve({ output: '{"results":["evidence"]}', references: ['Weekly sync, 2026-12-01'] }),
  };
  const host: ConversationHost = {
    identity: {
      agentName: 'Aria',
      organizationName: 'Example Org',
      retentionDays: options.retentionDays ?? 30,
      processorName: voice.processorName,
    },
    gate: new ResponseGate(['Aria']),
    voiceProvider: voice,
    tools: { definitions: [{ name: 'search_history', description: '', parameters: {} }], run: () => state.tool() },
    logger: pino({ level: 'silent' }),
    followUpWindowMilliseconds: 20_000,
    voiceSessionMilliseconds: 50 * 60_000,
    reconnectDelayMilliseconds: 5,
    access: () => Promise.resolve({ version: state.version, audience: state.audience }),
    presentParticipants: () => Promise.resolve(state.present),
    isSelf: (name) => name === 'Aria (AI)',
    spendResponse: () => Promise.resolve(state.responsesLeft-- > 0),
    recordTurn: (_speaker, turn) => {
      state.recorded.push(turn.text);
      return Promise.resolve();
    },
    recentTurns: () => Promise.resolve([]),
    forgetTranscript: () => {
      state.forgotten += 1;
      return Promise.resolve();
    },
    isIntroduced: () => Promise.resolve(state.introduced),
    markIntroduced: () => {
      state.introduced = true;
      return Promise.resolve();
    },
    postChat: (message) => {
      state.chat.push(message);
      return Promise.resolve();
    },
    setHealth: (healthy, reason) => {
      state.health.push(`${healthy ? 'healthy' : 'degraded'}:${reason}`);
      return Promise.resolve();
    },
    requestLeave: () => {
      state.leaveRequests += 1;
      return Promise.resolve();
    },
  };
  const conversation = new Conversation(host);
  open.push(conversation);
  return { conversation, voice, room, state, host };
}

const open: Conversation[] = [];
afterEach(() => {
  for (const conversation of open.splice(0)) conversation.close();
  vi.useRealTimers();
});

const search: ToolCall = { callId: 'call-1', name: 'search_history', argumentsJson: '{"query":"launch"}' };

describe('introduction', () => {
  it('sends no meeting audio to the voice provider until the disclosure has been heard', async () => {
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    room.say('private talk');
    expect(voice.current.heardAudio).toBe(0);
    expect(voice.current.configuration.vocabulary).toEqual(['Aria']);

    const spoken = voice.current.calls.find((call) => call.startsWith('speak:'));
    expect(spoken).toContain('AI participant');
    expect(spoken).toContain('Test Processor');
    expect(spoken).toContain('30 days');
    expect(spoken).toContain('stop recording');

    voice.current.say('Hello');
    voice.current.finish('Hello');
    room.say('still introducing');
    expect(voice.current.heardAudio).toBe(0);
    room.finishPlayback();
    await settle();
    expect(state.introduced).toBe(true);
    room.say('now it may listen');
    expect(voice.current.heardAudio).toBe(1);
  });

  it('tries again when the introduction could not be generated', async () => {
    const { conversation, voice, room } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    voice.current.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
    await vi.waitFor(() => expect(voice.current.calls.filter((call) => call.startsWith('speak:'))).toHaveLength(2));
  });

  it('leaves when the disclosure can never be given', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.leaveRequests).toBe(1);
    expect(room.isClosed).toBe(true);
  });

  it('gives people who join later the same disclosure in chat, once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, room, state } = createMeeting();
    await conversation.attachMedia(room);
    state.present = ['Dana', 'Lee', 'Sam'];
    await conversation.onParticipantsChanged();
    await conversation.onParticipantsChanged();
    await vi.advanceTimersByTimeAsync(3_000);
    const notices = state.chat.filter((message) => message.includes('just joined'));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('stop recording');
  });
});

describe('people who missed the introduction', () => {
  const notices = (chat: string[]) => chat.filter((message) => message.includes('just joined'));
  const fakeTimers = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  it('informs someone who arrived while it was being spoken, and nobody who was there', async () => {
    fakeTimers();
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    await settle();
    voice.current.say('Hello');
    voice.current.finish('Hello');
    state.present = ['Dana', 'Lee'];
    await conversation.onParticipantsChanged();
    room.finishPlayback();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notices(state.chat)).toHaveLength(1);
  });

  it('informs nobody again when everyone heard it', async () => {
    fakeTimers();
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    await settle();
    voice.current.say('Hello');
    voice.current.finish('Hello');
    room.finishPlayback();
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(notices(state.chat)).toEqual([]);
  });

  it('informs people after a restart, because nobody knows who had been told', async () => {
    fakeTimers();
    const { conversation, room, state } = createMeeting();
    await conversation.attachMedia(room);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(notices(state.chat)).toHaveLength(1);
  });

  it('repeats a notice that could not be posted, within a limit', async () => {
    fakeTimers();
    const { conversation, room, state, host } = createMeeting();
    let attempts = 0;
    host.postChat = (message) => {
      attempts += 1;
      if (attempts < 3) return Promise.reject(new Error('chat down'));
      state.chat.push(message);
      return Promise.resolve();
    };
    await conversation.attachMedia(room);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(attempts).toBe(3);
    expect(notices(state.chat)).toHaveLength(1);

    host.postChat = () => Promise.reject(new Error(`chat down ${(attempts += 1)}`));
    state.present = ['Dana', 'Lee'];
    await conversation.onParticipantsChanged();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(attempts).toBe(3 + 4);
  });

  it('posts the disclosure in chat once, however often it has to be spoken', async () => {
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    for (let failure = 1; failure <= 3; failure += 1) {
      voice.current.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
      await vi.waitFor(() => expect(voice.current.calls.filter((call) => call.startsWith('speak:'))).toHaveLength(failure + 1));
    }
    expect(state.chat).toHaveLength(1);
  });
});

describe('response gate in a live conversation', () => {
  it('stays silent, and asks no model, during ordinary talk', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    for (const line of ['What did we decide about pricing?', 'I think we should ship on Friday.', 'Can you send that?']) {
      voice.current.hearPerson(line);
    }
    await settle();
    expect(voice.current.calls).toEqual([]);
    expect(state.recorded).toHaveLength(3);
  });

  it('answers when addressed, then accepts a follow-up without its name', async () => {
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what did we decide?');
    await settle();
    expect(voice.current.count('respond')).toBe(1);
    voice.current.say('Friday.');
    voice.current.finish('Friday.');
    room.finishPlayback();

    voice.current.judgement = () => Promise.resolve(true);
    voice.current.hearPerson('And who owns it?');
    await settle();
    expect(voice.current.count('judge:addressed')).toBe(1);
    expect(voice.current.count('respond')).toBe(2);
  });

  it('stays silent when it cannot tell whether it was addressed', async () => {
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.judgement = () => Promise.reject(new Error('timeout'));
    voice.current.hearPerson('I think Aria got that wrong last week.');
    await settle();
    expect(voice.current.count('judge:addressed')).toBe(1);
    expect(voice.current.count('respond')).toBe(0);
  });

  it('stops answering at the meeting limit and says so once', async () => {
    const { conversation, voice, room, state } = createMeeting();
    state.responsesLeft = 0;
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what is next?');
    voice.current.hearPerson('Aria, hello?');
    await settle();
    expect(voice.current.count('respond')).toBe(0);
    expect(state.chat.filter((message) => message.includes('limit'))).toHaveLength(1);
  });
});

describe('interruption', () => {
  it('cancels generation, silences the room, and truncates to what was heard', async () => {
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, summarize last week');
    await settle();
    voice.current.say('Last week the team');
    room.heardMilliseconds = 740;
    voice.current.events.turnStarted();
    await settle();
    expect(voice.current.calls.slice(-2)).toEqual(['cancel', 'truncate:740']);
    expect(room.stoppedPlaybacks).toBe(1);

    voice.current.say(' decided');
    room.finishPlayback();
    expect(room.heard).toEqual([]);
  });

  it('is not triggered by a noise while the answer is still being prepared', async () => {
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, summarize last week');
    await settle();
    voice.current.events.turnStarted();
    await settle();
    expect(voice.current.count('cancel')).toBe(0);
  });
});

describe('an introduction that is disturbed', () => {
  const spoken = (calls: string[]) => calls.filter((call) => call.startsWith('speak:')).length;

  it('posts the disclosure and leaves within a minute when the voice provider cannot be reached', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    voice.failures = Number.POSITIVE_INFINITY;
    void conversation.attachMedia(room);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.chat).toHaveLength(1);
    expect(state.chat[0]).toContain('AI participant');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(state.leaveRequests).toBe(1);
  });

  it('is repeated when speaking failed and then the voice session dropped too', async () => {
    const { conversation, voice, room } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    // Reconnecting outlasts the repeat that was planned when speaking failed.
    voice.failures = 2;
    voice.current.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
    voice.current.events.closed('dropped');
    await vi.waitFor(() => expect(voice.sessions).toHaveLength(2));
    await vi.waitFor(() => expect(spoken(voice.current.calls)).toBe(1));
  });

  it('is repeated when nothing was said at all', async () => {
    const { conversation, voice, room } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    voice.current.finish('');
    await vi.waitFor(() => expect(spoken(voice.current.calls)).toBe(2));
  });

  it('waits for the room, so nobody hears only its end', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    voice.current.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
    room.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(spoken(voice.current.calls)).toBe(1);
    const returned = new SimulatedRoom();
    await conversation.attachMedia(returned);
    expect(spoken(voice.current.calls)).toBe(2);
    voice.current.say('Hello');
    voice.current.finish('Hello');
    returned.finishPlayback();
    await settle();
    expect(state.introduced).toBe(true);
  });
});

describe('answers that go wrong', () => {
  it('stops queued speech when an answer fails halfway, so it cannot talk over people', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, summarize last week');
    await settle();
    voice.current.say('Last week');
    room.heardMilliseconds = 300;
    voice.current.events.responseFinished({ status: 'failed', text: '', toolCalls: [] });
    await settle();
    expect(room.stoppedPlaybacks).toBe(1);
    expect(voice.current.count('truncate:300')).toBe(1);
    expect(state.chat).toEqual(["I couldn't complete that answer. Please ask me again."]);
  });

  it('gives up on an answer that never comes and can be asked again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what is open?');
    await settle();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(voice.sessions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2_000);
    await settle();
    expect(voice.sessions[0]?.isClosed).toBe(true);
    expect(state.chat).toContain("I couldn't complete that answer. Please ask me again.");
    voice.current.hearPerson('Aria, what is open?');
    await settle();
    expect(voice.sessions).toHaveLength(2);
    expect(voice.current.count('respond')).toBe(1);
  });

  it('does not give up on a long answer that is still being played', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, tell me everything');
    await settle();
    voice.current.events.speech(Buffer.alloc(48 * 60_000));
    voice.current.finish('Everything');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(voice.sessions).toHaveLength(1);
    room.finishPlayback();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(voice.sessions).toHaveLength(1);
  });
});

describe('audience and access', () => {
  it('checks access again before every answer and forgets what it had answered from', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what did we promise?');
    await settle();
    voice.current.say('A secret draft.');
    voice.current.finish('A secret draft.');
    room.finishPlayback();
    state.version = '2';
    voice.current.hearPerson('Aria, what else?');
    await settle();
    expect(voice.sessions).toHaveLength(2);
    expect(voice.current.configuration.context).toContain('what else?');
    expect(voice.current.configuration.context).not.toContain('secret draft');
  });

  it('gives an unauthorized audience nothing of the earlier conversation', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('The acquisition closes in May.');
    await settle();
    state.audience = { cleared: false, reason: 'participants_unknown' };
    voice.current.hearPerson('Aria, what is next?');
    await settle();
    expect(voice.current.configuration.context).not.toContain('acquisition');
  });

  it('checks access when the introduction ends', async () => {
    const { conversation, voice, room, state } = createMeeting({ introduced: false });
    await conversation.attachMedia(room);
    voice.current.say('Hello');
    voice.current.finish('Hello');
    state.audience = { cleared: false, reason: 'unlisted_participant', names: ['Stranger'] };
    room.finishPlayback();
    await settle();
    expect(voice.current.configuration.tools).toEqual([]);
  });

  it('opens without memory or tools when the audience is not authorized', async () => {
    const { conversation, voice, room, state } = createMeeting();
    state.audience = { cleared: false, reason: 'participants_unknown' };
    await conversation.attachMedia(room);
    expect(voice.current.configuration.tools).toEqual([]);
    expect(voice.current.configuration.context).toBe('');
    expect(room.presences.at(-1)).toBe('paused');
  });

  it('treats a failed authorization check as not authorized', async () => {
    const { conversation, voice, room, host } = createMeeting();
    host.access = () => Promise.reject(new Error('database down'));
    await conversation.attachMedia(room);
    expect(voice.current.configuration.tools).toEqual([]);
  });

  it('stops mid-sentence and drops everything retrieved when an unlisted person joins', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    const first = voice.current;
    first.hearPerson('Aria, what did we promise?');
    await settle();
    first.finish('', [search]);
    await settle();
    first.say('You promised');
    state.audience = { cleared: false, reason: 'unlisted_participant', names: ['Stranger'] };
    await conversation.onParticipantsChanged();
    expect(room.stoppedPlaybacks).toBe(1);
    expect(first.isClosed).toBe(true);
    expect(voice.current).not.toBe(first);
    expect(voice.current.configuration.tools).toEqual([]);
    expect(voice.current.count('respond')).toBe(0);
    expect(state.chat.some((message) => message.includes('Stranger'))).toBe(true);
    expect(state.chat.some((message) => message.startsWith('Sources:'))).toBe(false);
  });

  it('never gives the model a result when the audience changed during the lookup', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    const first = voice.current;
    first.hearPerson('Aria, what did we promise?');
    await settle();
    state.tool = () => {
      state.audience = { cleared: false, reason: 'unlisted_participant', names: ['Stranger'] };
      return Promise.resolve({ output: 'secret', references: ['secret source'] });
    };
    first.finish('', [search]);
    await settle();
    expect(first.toolResults).toEqual([]);
    expect(voice.current.toolResults).toEqual([]);
  });

  it('restarts the answer without revoked sources when evidence is withdrawn during a lookup', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what did we promise?');
    await settle();
    voice.current.finish('', [search]);
    await settle();
    state.tool = () => {
      state.version = '2';
      return Promise.resolve({ output: 'second', references: ['second source'] });
    };
    voice.current.finish('', [{ ...search, callId: 'call-2' }]);
    await settle();
    expect(voice.sessions).toHaveLength(2);
    expect(voice.current.count('respond')).toBe(1);
    voice.current.say('I found nothing.');
    voice.current.finish('I found nothing.');
    room.finishPlayback();
    await settle();
    expect(state.chat.filter((message) => message.startsWith('Sources:'))).toEqual([]);
  });

  it('cannot fall back to an older access while recovering a lost session', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    let release: () => void = () => undefined;
    voice.beforeConnected = () => new Promise((resolve) => (release = resolve));
    voice.current.events.closed('network');
    await settle();
    // The recovery now hangs with the old access, while anything opened later connects at once.
    voice.beforeConnected = () => Promise.resolve();
    state.audience = { cleared: false, reason: 'participants_unknown' };
    const change = conversation.onParticipantsChanged();
    await settle();
    release();
    await change;
    await settle();
    expect(voice.current.configuration.tools).toEqual([]);
    const replacements = voice.sessions.slice(1);
    expect(replacements.filter((session) => !session.isClosed)).toEqual([voice.current]);
  });

  it('posts sources only after the answer was heard', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what did we promise?');
    await settle();
    voice.current.finish('', [search]);
    await settle();
    voice.current.say('You promised a draft.');
    voice.current.finish('You promised a draft.');
    expect(state.chat).toEqual([]);
    room.finishPlayback();
    await settle();
    expect(state.chat).toEqual(['Sources: Weekly sync, 2026-12-01']);
  });

  it('bounds how many lookups one answer may make', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, what did we promise?');
    await settle();
    for (let round = 0; round < 10; round += 1) {
      voice.current.finish('', [search]);
      await settle();
    }
    expect(voice.current.toolResults.filter((result) => result.includes('evidence'))).toHaveLength(4);
    expect(state.chat).toContain("I couldn't complete that answer. Please ask me again.");
  });
});

describe('objection and dismissal', () => {
  it('stops, deletes the transcript and leaves when someone objects aloud', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, stop recording');
    await settle();
    expect(voice.current.isClosed).toBe(true);
    expect(state).toMatchObject({ forgotten: 1, leaveRequests: 1, recorded: [] });
  });

  it('accepts an objection in chat even while the voice provider is down', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.failures = Number.POSITIVE_INFINITY;
    state.version = '2';
    voice.current.hearPerson('Aria, what did we decide?');
    await settle();
    conversation.onChat('Dana', 'Aria, stop recording');
    await settle();
    expect(state).toMatchObject({ forgotten: 1, leaveRequests: 1 });
  });

  it('acts on the announced words without a comma while the voice provider is down', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.failures = Number.POSITIVE_INFINITY;
    voice.current.events.closed('network');
    conversation.onChat('Dana', 'Aria stop recording');
    await settle();
    expect(state).toMatchObject({ forgotten: 1, leaveRequests: 1 });
  });

  it.each(['aloud', 'in chat'])('asks the model about an objection made without its name %s', async (way) => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.judgement = () => Promise.resolve(true);
    if (way === 'aloud') voice.current.hearPerson("I really don't want to be recorded.");
    else conversation.onChat('Dana', "I really don't want to be recorded.");
    await settle();
    expect(state).toMatchObject({ forgotten: 1, leaveRequests: 1 });
  });

  it.each(['aloud', 'in chat'])('says which words to use when it cannot judge an objection made %s', async (way) => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.judgement = () => Promise.reject(new Error('timeout'));
    if (way === 'aloud') voice.current.hearPerson("I really don't want to be recorded.");
    else conversation.onChat('Dana', "I really don't want to be recorded.");
    await settle();
    expect(state.forgotten).toBe(0);
    expect(state.chat.join()).toContain('Aria, stop recording');
  });

  it('accepts an objection in chat during the introduction, and before any audio has connected', async () => {
    const during = createMeeting({ introduced: false });
    await during.conversation.attachMedia(during.room);
    during.conversation.onChat('Dana', 'Aria, stop recording');
    const before = createMeeting({ introduced: false });
    before.conversation.onChat('Dana', 'Aria, stop recording');
    await settle();
    expect(during.state).toMatchObject({ forgotten: 1, leaveRequests: 1 });
    expect(before.state).toMatchObject({ forgotten: 1, leaveRequests: 1 });
  });

  it.each(['dismissed', 'removed'])('still deletes the transcript when someone objects after the agent was %s', async (way) => {
    const { conversation, room, state } = createMeeting();
    await conversation.attachMedia(room);
    if (way === 'dismissed') conversation.onChat('Dana', 'Aria, leave');
    else conversation.close();
    conversation.onChat('Lee', 'Aria, stop recording');
    conversation.onChat('Lee', 'Aria, stop recording');
    await settle();
    expect(state.forgotten).toBe(1);
    expect(state.chat.at(-1)).toContain('has been deleted');
  });

  it.each([
    ['yes', 1],
    ['no', 0],
    ['unanswered', 1],
  ])('settles an objection still being judged when the meeting ends: %s', async (judgement, forgotten) => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    let settleJudgement: () => void = () => undefined;
    voice.current.judgement = () =>
      new Promise((resolve, reject) => {
        settleJudgement = () => (judgement === 'unanswered' ? reject(new Error('closed')) : resolve(judgement === 'yes'));
      });
    voice.current.hearPerson("I really don't want to be recorded.");
    await settle();
    conversation.close();
    settleJudgement();
    await settle();
    expect(state.forgotten).toBe(forgotten);
  });

  it('says nothing about an answer that an objection made pointless', async () => {
    const { conversation, voice, room, state, host } = createMeeting();
    await conversation.attachMedia(room);
    let allow: (allowed: boolean) => void = () => undefined;
    host.spendResponse = () => new Promise((resolve) => (allow = resolve));
    voice.current.hearPerson('Aria, what is open?');
    await settle();
    conversation.onChat('Dana', 'Aria, stop recording');
    allow(true);
    await settle();
    expect(state.chat).toHaveLength(1);
  });

  it('keeps trying to delete and to leave until both have worked', async () => {
    const { conversation, room, state, host } = createMeeting();
    await conversation.attachMedia(room);
    const forgetTranscript = host.forgetTranscript.bind(host);
    const requestLeave = host.requestLeave.bind(host);
    let failures = 4;
    const failing = (action: () => Promise<void>) => () => (failures-- > 0 ? Promise.reject(new Error('database down')) : action());
    host.forgetTranscript = failing(forgetTranscript);
    host.requestLeave = failing(requestLeave);
    conversation.onChat('Dana', 'Aria, stop recording');
    await vi.waitFor(() => expect(state).toMatchObject({ forgotten: 1, leaveRequests: 1 }));
  });

  it('does not take its own notice for an objection', async () => {
    const { conversation, room, state } = createMeeting();
    await conversation.attachMedia(room);
    conversation.onChat('Aria (AI)', 'Aria, stop recording');
    await settle();
    expect(state.forgotten).toBe(0);
  });

  it('keeps the transcript when it is only asked to leave', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, please leave the meeting');
    await settle();
    expect(state).toMatchObject({ forgotten: 0, leaveRequests: 1 });
  });

  it('says so when the transcript could not be deleted', async () => {
    const { conversation, voice, room, state, host } = createMeeting();
    host.forgetTranscript = () => Promise.reject(new Error('database down'));
    await conversation.attachMedia(room);
    voice.current.hearPerson('Aria, stop recording');
    await settle();
    expect(state.chat.join()).toContain('Deleting the transcript failed');
    expect(state.leaveRequests).toBe(1);
  });
});

describe('recovery', () => {
  it('counts sessions that open and drop at once as failures', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    for (let drop = 1; drop <= 4; drop += 1) {
      voice.current.events.closed('dropped');
      await vi.waitFor(() => expect(voice.sessions).toHaveLength(drop + 1));
    }
    await settle();
    expect(state.health.at(-1)).toBe('degraded:voice_unavailable');
  });

  it('starts over when the first connection failed halfway', async () => {
    const { conversation, voice, room, host } = createMeeting({ introduced: false });
    const recentTurns = host.recentTurns.bind(host);
    host.recentTurns = () => Promise.reject(new Error('database down'));
    await expect(conversation.attachMedia(room)).rejects.toThrow('database down');
    host.recentTurns = recentTurns;
    await conversation.attachMedia(new SimulatedRoom());
    expect(voice.current.calls.filter((call) => call.startsWith('speak:'))).toHaveLength(1);
  });

  it('reports degraded after repeated failures and healthy once the voice returns', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    voice.failures = 4;
    voice.current.events.closed('network');
    await vi.waitFor(() => expect(state.health).toEqual(['healthy:voice_connected', 'degraded:voice_unavailable', 'healthy:voice_connected']));
    expect(voice.sessions).toHaveLength(2);
  });

  it('carries the conversation into the replacement session', async () => {
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    voice.current.hearPerson('The launch moved to Friday.');
    await settle();
    voice.current.events.closed('expired');
    await vi.waitFor(() => expect(voice.sessions).toHaveLength(2));
    expect(voice.current.configuration.context).toContain('The launch moved to Friday.');
  });

  it('replaces an aging session before the provider ends it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { conversation, voice, room } = createMeeting();
    await conversation.attachMedia(room);
    await vi.advanceTimersByTimeAsync(49 * 60_000);
    expect(voice.sessions).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(voice.sessions).toHaveLength(2);
    expect(voice.sessions[0]?.isClosed).toBe(true);
  });

  it('is degraded while the room audio is gone and does not introduce itself twice', async () => {
    const { conversation, voice, room, state } = createMeeting();
    await conversation.attachMedia(room);
    room.disconnect();
    await settle();
    expect(state.health).toEqual(['healthy:voice_connected', 'degraded:audio_lost']);
    await conversation.attachMedia(new SimulatedRoom());
    expect(state.health).toEqual(['healthy:voice_connected', 'degraded:audio_lost', 'healthy:audio_connected']);
    expect(voice.current.calls.filter((call) => call.startsWith('speak:'))).toEqual([]);
  });
});
