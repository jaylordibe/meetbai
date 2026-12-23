const REQUEST_TIMEOUT_MILLISECONDS = 10_000;

/** A free, read-only request used by diagnostics. */
export async function checkModelAccess(apiKey: string, model: string): Promise<void> {
  const response = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(model)}`, {
    headers: { Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
}
