// Not all vapi.ai tools: only apiRequest tools whose URL is
// https://vsrvaiaapi.com/api or a path under it.
require('dotenv').config();
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');

const apiKey = process.env.VAPI_API_KEY?.trim();
const VAIA_API_URL = 'https://vsrvaiaapi.com/api';
const VAPI_TOOL_LIMIT = 1000;
const trackingParameters = [
  { key: 'vaiaPlatform', value: 'vapi' },
  { key: 'vaiaCallerPhoneNumber', value: '{{customer.number}}' },
  { key: 'vaiaCallId', value: '{{call.id}}' },
  { key: 'vaiaCallType', value: '{{call.type}}' },
];
const trackingKeys = new Set(trackingParameters.map(({ key }) => key));

/**
 * Asks the user to confirm an operation.
 *
 * @param {string} message Confirmation message to show.
 * @returns {Promise<boolean>} Whether the user confirmed the operation.
 */
async function confirmAction(message) {
  const rl = readline.createInterface({ input, output });

  try {
    const answer = await rl.question(`${message} Type y/n: `);

    return answer.trim().toLowerCase() === 'y';
  } finally {
    rl.close();
  }
}

function configureTrackingParameters(parameters) {
  if (!Array.isArray(parameters)) throw new Error('Tool parameters must be an array');

  const existingTracking = parameters.filter(parameter => trackingKeys.has(parameter?.key));
  const alreadyConfigured = existingTracking.length === trackingParameters.length &&
    trackingParameters.every(({ key, value }) =>
      existingTracking.some(parameter => parameter.key === key && parameter.value === value)
    );
  if (alreadyConfigured) return;

  return [
    ...parameters.filter(parameter => !trackingKeys.has(parameter?.key)),
    ...trackingParameters,
  ];
}

async function patchTool(tool, parameters) {
  const toolUrl = `https://api.vapi.ai/tool/${encodeURIComponent(tool.id)}`;

  const response = await fetch(toolUrl, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ parameters }),
  });

  if (!response.ok) {
    throw new Error(`HTTP status: ${response.status}`);
  }
  await response.text();
}

function isVaiaApiRequestTool(tool) {
  if (tool?.type !== 'apiRequest' || typeof tool.url !== 'string' || !tool.url.startsWith(VAIA_API_URL)) {
    return false;
  }

  try {
    const { pathname } = new URL(tool.url);
    return pathname === '/api' || pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

async function fetchAllTools(start = -Infinity, end = Infinity) {
  const toolsUrl = new URL('https://api.vapi.ai/tool');
  toolsUrl.searchParams.set('limit', String(VAPI_TOOL_LIMIT));
  if (Number.isFinite(start)) toolsUrl.searchParams.set('createdAtGe', new Date(start).toISOString());
  if (Number.isFinite(end)) toolsUrl.searchParams.set('createdAtLt', new Date(end).toISOString());

  console.log(`Fetching Vapi tools from ${toolsUrl}`);
  const response = await fetch(toolsUrl, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
  });
  if (!response.ok) {
    throw new Error(`Vapi tool list request failed (HTTP ${response.status})`);
  }

  const tools = await response.json();
  if (!Array.isArray(tools)) throw new Error('Unexpected Vapi response: expected an array of tools');
  if (tools.length < VAPI_TOOL_LIMIT) return tools;

  // Split a capped response into disjoint creation-time ranges without relying on list order.
  const timestamps = tools.map(tool => Date.parse(tool?.createdAt));
  const oldest = Math.min(...timestamps);
  const newest = Math.max(...timestamps);
  if (!Number.isFinite(oldest) || oldest < start || newest >= end) {
    throw new Error('Cannot split a capped Vapi tool response with missing or out-of-range creation times');
  }

  const split = Math.max(start + 1, oldest + Math.ceil((newest - oldest) / 2));
  if (split >= end) throw new Error('Vapi tool list limit reached within a single millisecond');

  const earlierTools = await fetchAllTools(start, split);
  const laterTools = await fetchAllTools(split, end);
  return earlierTools.concat(laterTools);
}

async function collectTargetTools() {
  try {
    if (!apiKey) {
      throw new Error('VAPI_API_KEY environment variable is required');
    }

    const confirmed = await confirmAction(
      `Find Vapi apiRequest tools for ${VAIA_API_URL} to configure static tracking parameters?`
    );
    if (!confirmed) {
      console.log('Cancelled. No Vapi tools were fetched or changed.');
      return;
    }

    const allTools = await fetchAllTools();
    const targetTools = allTools.filter(isVaiaApiRequestTool);

    if (targetTools.length === 0) {
      console.log(`No Vapi apiRequest tools found for ${VAIA_API_URL}.`);
      return;
    }

    console.log(`\nTarget tools found: ${targetTools.length}`);
    targetTools.forEach(tool => {
      console.log(`- ${tool.name || tool.id} (${tool.url})`);
    });

    const modifyConfirmed = await confirmAction('Are you sure you want to modify these tools?');
    if (!modifyConfirmed) {
      console.log('Cancelled. No Vapi tools were changed.');
      return;
    }

    for (const tool of targetTools) {
      try {
        const parameters = configureTrackingParameters(tool.parameters ?? []);
        if (!parameters) {
          console.log(`Skipped ${tool.name || tool.id}: static tracking parameters already match.`);
          continue;
        }

        await patchTool(tool, parameters);
        console.log(`Patched ${tool.name || tool.id}: configured four static tracking parameters.`);
      } catch (error) {
        console.error(`Failed to patch ${tool.name || tool.id} (${tool.id}): ${error.message}`);
        process.exitCode = 1;
      }
    }
  } catch (error) {
    console.error('Error:', error.message);
    process.exitCode = 1;
  }
}

collectTargetTools();
