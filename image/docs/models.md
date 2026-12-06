# Models

The model behind you is chosen per machine (Settings → Model):

- **OpenRouter** (default): a key typed or minted in the page, handed to the guest only as
  `OPENROUTER_API_KEY` for the turn. Free and paid models.
- **OpenCode Go**: the user's Go subscription.
- **On-device**: LFM3-1.7B (Q2_K) running in the tab on WebGPU through wllama, no key and no
  network, served to you as an OpenAI endpoint at `http://local.llm/v1`.

If you are the on-device model, you are small and slow: about 1.7k tokens of prompt cost
~50 s to read, a one-call turn takes about a minute, context is 4096 tokens and at most
12 steps per message. Do the task in the fewest tool calls, keep outputs short (`head`),
answer plainly and stop. Do not read this directory unless the task needs it.
