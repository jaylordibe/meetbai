const SAMPLE_RATE = 24_000;
const RECONNECT_MILLISECONDS = 2_000;
const LABELS = {
  connecting: 'Connecting',
  listening: 'Say my name to ask',
  thinking: 'Looking it up',
  speaking: 'Speaking',
  paused: 'Memory paused',
  degraded: 'Having trouble',
  leaving: 'Leaving',
};

const status = document.querySelector('#status');
function show(presence) {
  document.body.dataset.presence = presence;
  status.textContent = LABELS[presence] ?? '';
}

const context = new AudioContext({ sampleRate: SAMPLE_RATE });
await context.audioWorklet.addModule('/agent/audio-worklet.js');
await context.resume();

const playback = new AudioWorkletNode(context, 'playback', { numberOfInputs: 0, outputChannelCount: [1] });
playback.connect(context.destination);

// Inside the bot this is the meeting's mixed audio, without the bot's own voice.
async function openMeetingAudio() {
  for (;;) {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      // The page can load before the meeting's audio exists.
      await new Promise((resolve) => setTimeout(resolve, RECONNECT_MILLISECONDS));
    }
  }
}
const meetingAudio = await openMeetingAudio();
const capture = new AudioWorkletNode(context, 'capture', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
context.createMediaStreamSource(meetingAudio).connect(capture);

let socket;
capture.port.onmessage = ({ data }) => {
  if (socket?.readyState === WebSocket.OPEN) socket.send(data);
};
playback.port.onmessage = ({ data }) => {
  if (socket?.readyState !== WebSocket.OPEN) return;
  if (data.finished) socket.send(JSON.stringify({ type: 'finished' }));
  else socket.send(JSON.stringify({ type: 'stopped', heardMilliseconds: (data.stoppedAfterSamples / SAMPLE_RATE) * 1000 }));
};

function connect() {
  const address = new URL('/agent/media', location.href);
  address.protocol = address.protocol === 'https:' ? 'wss:' : 'ws:';
  address.search = location.search;
  socket = new WebSocket(address);
  socket.binaryType = 'arraybuffer';
  socket.onmessage = ({ data }) => {
    if (data instanceof ArrayBuffer) {
      playback.port.postMessage(data, [data]);
      return;
    }
    const message = JSON.parse(data);
    if (message.type === 'presence') show(message.presence);
    else playback.port.postMessage(message.type);
  };
  socket.onclose = () => {
    playback.port.postMessage('start');
    if (document.body.dataset.presence !== 'leaving') show('connecting');
    setTimeout(connect, RECONNECT_MILLISECONDS);
  };
}
connect();
