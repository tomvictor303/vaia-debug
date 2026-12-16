const VAPI_URL = 'https://api.vapi.ai';
const PAGE_LIMIT = 1000;

function fetchVapiAssistants(apiKey, options) {
  return fetchVapiCollection('assistant', apiKey, options);
}

function fetchVapiSquads(apiKey, options) {
  return fetchVapiCollection('squad', apiKey, options);
}

async function fetchVapiCollection(resource, apiKey, { start = -Infinity, end = Infinity, fetchPage = fetch } = {}) {
  if (!apiKey) throw new Error('VAPI_API_KEY environment variable is required');

  const url = new URL(`${VAPI_URL}/${resource}`);
  url.searchParams.set('limit', String(PAGE_LIMIT));
  if (Number.isFinite(start)) url.searchParams.set('createdAtGe', new Date(start).toISOString());
  if (Number.isFinite(end)) url.searchParams.set('createdAtLt', new Date(end).toISOString());

  const response = await fetchPage(url, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Vapi ${resource} lookup failed (HTTP ${response.status})`);

  const records = await response.json();
  if (!Array.isArray(records)) throw new Error(`Unexpected Vapi response: expected an array of ${resource}s`);
  if (records.length < PAGE_LIMIT) return records;

  // Split a capped response into disjoint time ranges independently of API sort order.
  const timestamps = records.map(record => Date.parse(record?.createdAt));
  const oldest = Math.min(...timestamps);
  const newest = Math.max(...timestamps);
  if (!Number.isFinite(oldest) || oldest < start || newest >= end) {
    throw new Error(`Cannot split a capped ${resource} response with missing or out-of-range creation times`);
  }
  const split = Math.max(start + 1, oldest + Math.ceil((newest - oldest) / 2));
  if (split >= end) throw new Error(`Vapi ${resource} list limit reached within a single millisecond`);

  const earlier = await fetchVapiCollection(resource, apiKey, { start, end: split, fetchPage });
  const later = await fetchVapiCollection(resource, apiKey, { start: split, end, fetchPage });
  return earlier.concat(later);
}

module.exports = { fetchVapiAssistants, fetchVapiSquads };
