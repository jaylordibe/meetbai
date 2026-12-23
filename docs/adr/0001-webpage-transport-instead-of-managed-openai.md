# 1. Use Recall.ai's webpage output, not its managed OpenAI integration

Recall.ai can connect a bot to OpenAI Realtime itself. Controlling when that session responds needs the
OpenAI call ID, which Recall.ai's own example obtains from an endpoint absent from its API reference.
The product must decide in code when it speaks, so it cannot rest on that.

Meetbai uses the documented webpage output instead. A page we serve receives the meeting's audio without
the bot's own voice, and plays our audio back. Our server holds the OpenAI connection.

**Consequences.** Full control over responses, interruption and history; the OpenAI key never leaves the
server; the voice provider can be replaced alone. The cost is one more audio hop and a public HTTPS address.
