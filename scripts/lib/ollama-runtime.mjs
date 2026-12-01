export async function inspectOllamaRuntime({
  baseUrl,
  model,
  fetchImpl = fetch,
  requireIdle = false,
} = {}) {
  const normalizedBaseUrl = String(baseUrl || '').replace(/\/+$/u, '');
  if (!normalizedBaseUrl || !model) throw new Error('Ollama configuration is incomplete.');
  const tagsResponse = await fetchImpl(`${normalizedBaseUrl}/api/tags`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!tagsResponse.ok) throw new Error(`Ollama model inventory returned HTTP ${tagsResponse.status}.`);
  const tags = await tagsResponse.json();
  const installed = (Array.isArray(tags.models) ? tags.models : []).some((entry) => entry?.name === model);
  if (!installed) throw new Error('The configured Ollama model is not installed.');
  const psResponse = await fetchImpl(`${normalizedBaseUrl}/api/ps`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!psResponse.ok) throw new Error(`Ollama process inventory returned HTTP ${psResponse.status}.`);
  const ps = await psResponse.json();
  const loadedModelCount = Array.isArray(ps.models) ? ps.models.length : 0;
  if (requireIdle && loadedModelCount > 0) throw new Error('Ollama is already in use.');
  return { installed: true, loadedModelCount };
}
