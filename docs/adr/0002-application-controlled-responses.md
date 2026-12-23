# 2. The application decides when to respond

A prompt that says "stay silent unless addressed" fails unpredictably. OpenAI's `create_response` and
`interrupt_response` are switched off, and only `ResponseGate` leads to a response.

Names are matched deterministically. The model is consulted only for ambiguous turns and short follow-ups,
outside the conversation, and silence is the answer to any error.

**Consequences.** Ordinary talk can never produce speech. A name that is badly transcribed can produce
silence; operators add spellings with `setup --alias`.
