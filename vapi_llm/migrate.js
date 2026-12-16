const fs = require('node:fs/promises');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin, stdout } = require('node:process');
const { setTimeout: delay } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');
const { fetchVapiAssistants, fetchVapiSquads } = require('../utils/vapi_util');
const { RETIRING_OPENAI_MODELS } = require('./check_llm_usage');

const VAPI_URL = 'https://api.vapi.ai';
const SOURCE_MODELS = new Set(['gpt-4.1', 'gpt-4.1-2025-04-14']);
const TARGET = { provider: 'openai', model: 'gpt-6-luna', reasoningEffort: 'low', maxTokens: 10000 };
const PATCH_DELAY_MS = 1000;
const MAX_RETRIES = 4;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);
// GPT-6 with reasoning uses neither sampling overrides nor legacy cache retention.
const OMITTED_MODEL_FIELDS = [
  'serviceTier', 'temperature', 'topP', 'top_p', 'topLogprobs', 'top_logprobs',
  'logprobs', 'promptCacheRetention', 'prompt_cache_retention',
];

async function fetchWithRetries(url, options, reconcilePatch) {
  const request = new URL(url);
  const label = `${options.method ?? 'GET'} ${request.pathname}`;

  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(request, { ...options, signal: AbortSignal.timeout(30000) });
    } catch {
      // A transport failure can leave a PATCH outcome unknown.
    }
    if (response?.ok) return response;

    const status = response?.status;
    const failure = new Error(`${label} failed (${status ? `HTTP ${status}` : 'network error or timeout'})`);
    const retryable = !response || RETRYABLE_STATUS.has(status);
    await response?.body?.cancel().catch(() => {});
    if (!retryable) throw failure;

    if (attempt < MAX_RETRIES) {
      const retryAfter = response?.headers.get('Retry-After');
      const retryAfterMs = /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : Date.parse(retryAfter) - Date.now();
      const waitMs = Math.max(1000 * 2 ** attempt, retryAfterMs || 0);
      if (waitMs > 2_147_483_647) throw failure;

      console.warn(`${label} received ${status ? `HTTP ${status}` : 'a transport error'}. Retrying in ${Math.ceil(waitMs / 1000)}s.`);
      await delay(waitMs);
    }
    if (reconcilePatch && status !== 429 && await reconcilePatch()) return;
    if (attempt === MAX_RETRIES) throw failure;
  }
}

async function getVapiJson(apiKey, route) {
  const response = await fetchWithRetries(new URL(route, VAPI_URL), {
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
  });
  return response.json();
}

async function getAssistant(apiKey, id) {
  const assistant = await getVapiJson(apiKey, `/assistant/${encodeURIComponent(id)}`);
  if (assistant?.id !== id) throw new Error('Vapi returned a different assistant ID');
  return assistant;
}

function isMigrationCandidate(config) {
  return config?.provider === TARGET.provider && SOURCE_MODELS.has(config.model);
}

function buildTargetModel(originalModel) {
  const model = { ...originalModel, ...TARGET };
  for (const field of OMITTED_MODEL_FIELDS) delete model[field];
  return model;
}

function matchesModel(actual, expected) {
  return actual?.serviceTier == null && Object.entries(expected).every(([key, value]) =>
    isDeepStrictEqual(actual?.[key], value)
  );
}

async function updateAssistantModel(apiKey, id, originalModel, model) {
  const url = new URL(`/assistant/${encodeURIComponent(id)}`, VAPI_URL);
  const response = await fetchWithRetries(url, {
    method: 'PATCH',
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  }, async () => {
    const current = await getAssistant(apiKey, id);
    if (matchesModel(current.model, model)) return true;
    if (!isDeepStrictEqual(current.model, originalModel)) {
      throw new Error('Assistant model changed during an ambiguous PATCH attempt');
    }
    return false;
  });
  await response?.body?.cancel().catch(() => {});

  const saved = await getAssistant(apiKey, id);
  if (!matchesModel(saved.model, model)) throw new Error('Saved model verification failed');
}

function reportRetiringModels(label, model, { primary = true, inheritedProvider, deprecations = [] } = {}) {
  const provider = model?.provider ?? inheritedProvider;
  const references = new Map();
  if (!provider || provider === 'openai') {
    const fallbacks = Array.isArray(model?.fallbackModels) ? model.fallbackModels : [];
    for (const [index, id] of [model?.model, ...fallbacks].entries()) {
      if ((index > 0 || primary) && RETIRING_OPENAI_MODELS.has(id)) {
        const slot = index === 0 ? 'model' : `model.fallbackModels[${index - 1}]`;
        references.set(slot, { provider, model: id });
      }
    }
  }

  for (const entry of deprecations) {
    if (entry?.slot && entry.model?.startsWith('gpt-') && (primary || /^model\.fallbackModels\[/.test(entry.slot))) {
      references.set(entry.slot, entry);
    }
  }

  for (const [slot, entry] of references) {
    const date = entry.retirementDate ? ` | retirement ${entry.retirementDate}` : '';
    console.log(`  - ${label} | ${slot} | ${entry.provider ?? 'provider unspecified'}/${entry.model}${date}`);
  }
  return references.size;
}

async function auditModelReferences(apiKey, assistants) {
  let failures = 0;
  let found = 0;
  console.log('\nRetiring saved assistant fallback models');
  for (const assistant of assistants) {
    found += reportRetiringModels(`${assistant.name || '(unnamed)'} (${assistant.id})`, assistant.model, {
      primary: false,
      deprecations: assistant.modelDeprecations ?? [],
    });
  }
  if (!found) console.log('  None found.');

  console.log('\nSquad model overrides and version pins');
  try {
    const squads = await fetchVapiSquads(apiKey, { fetchPage: fetchWithRetries });
    const byId = new Map(assistants.map(assistant => [assistant.id, assistant]));
    found = 0;
    for (const squad of squads) {
      const label = `${squad.name || '(unnamed squad)'} (${squad.id})`;
      const sharedModel = squad.membersOverrides?.model;
      found += reportRetiringModels(`${label} | shared override`, sharedModel, {
        deprecations: squad.modelDeprecations ?? [],
      });
      for (const [index, member] of (squad.members ?? []).entries()) {
        const assistant = byId.get(member.assistantId);
        const memberLabel = `${label} | member ${index + 1} (${member.assistantId ?? 'inline assistant'})`;
        const inlineModel = member.assistant?.model;
        found += reportRetiringModels(`${memberLabel} | inline model`, inlineModel);
        found += reportRetiringModels(`${memberLabel} | override`, member.assistantOverrides?.model, {
          inheritedProvider: sharedModel?.provider ?? inlineModel?.provider ?? assistant?.model?.provider,
        });
        if (member.assistantVersion && member.assistantVersion !== 'latest') {
          console.log(`  - ${memberLabel} | pinned to ${member.assistantVersion}`);
          found += 1;
        }
      }
    }
    if (!found) console.log('  None found.');
  } catch (error) {
    console.error(`  Squad audit incomplete: ${error.message}`);
    failures += 1;
  }

  console.log('\nRetiring model references in published assistant versions');
  found = 0;
  let versionsReviewed = 0;
  for (const assistant of assistants) {
    if (!assistant.latestVersion) continue;
    const label = `${assistant.name || '(unnamed)'} (${assistant.id})`;
    const route = new URL(`/assistant/${encodeURIComponent(assistant.id)}/versions`, VAPI_URL);
    route.searchParams.set('limit', '20');
    const seenCursors = new Set();
    try {
      for (;;) {
        const { results, metadata } = await getVapiJson(apiKey, route);
        if (!Array.isArray(results) || typeof metadata?.hasNextPage !== 'boolean') {
          throw new Error('Unexpected published version list response');
        }
        for (const version of results) {
          versionsReviewed += 1;
          found += reportRetiringModels(`${label} ${version.version}`, version.model, {
            deprecations: version.modelDeprecations ?? [],
          });
        }
        if (!metadata.hasNextPage) break;
        const cursor = metadata.nextCursor;
        if (typeof cursor !== 'string' || !cursor || seenCursors.has(cursor)) {
          throw new Error('Invalid published version pagination cursor');
        }
        seenCursors.add(cursor);
        route.searchParams.set('cursor', cursor);
      }
    } catch (error) {
      console.error(`  Version audit incomplete for ${label}: ${error.message}`);
      failures += 1;
    }
  }
  if (!found) console.log('  None found in the versions reviewed.');
  console.log(`Published versions reviewed: ${versionsReviewed} | Audit failures: ${failures}`);
  return failures;
}

async function confirmMigration(count) {
  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    const answer = await rl.question(`Update the primary model for ${count} assistant(s)? Type y/n: `);
    return answer.trim().toLowerCase() === 'y';
  } finally {
    rl.close();
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const apiKey = process.env.VAPI_API_KEY?.trim();
  const assistants = await fetchVapiAssistants(apiKey, { fetchPage: fetchWithRetries });
  const auditFailures = await auditModelReferences(apiKey, assistants);
  if (auditFailures) process.exitCode = 1;

  const pending = assistants.filter(assistant => isMigrationCandidate(assistant.model));
  let skipped = assistants.length - pending.length;
  console.log(`\nAssistants scanned: ${assistants.length} | Primary models to migrate: ${pending.length} | Out of scope: ${skipped}`);
  for (const { id, name, model } of pending) {
    const removed = OMITTED_MODEL_FIELDS.filter(field => Object.hasOwn(model, field));
    const details = removed.length ? ` | omit ${removed.join(', ')}` : '';
    console.log(`  - Pending ${name || '(unnamed)'} (${id}) | ${model.model} -> ${TARGET.model}${details}`);
  }
  if (!pending.length) return;
  if (!await confirmMigration(pending.length)) {
    console.log('Migration cancelled.');
    return;
  }

  const backupDir = path.join(__dirname, '..', 'backup');
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  await fs.mkdir(backupDir, { recursive: true });

  let updated = 0;
  let failed = 0;
  let isFirstPatchAttempt = true;
  for (const { id, name, model: listedModel } of pending) {
    const label = `${name || '(unnamed)'} (${id}) | ${listedModel.model} -> ${TARGET.model}`;
    try {
      const current = await getAssistant(apiKey, id);
      if (!isMigrationCandidate(current.model) || current.model.model !== listedModel.model) {
        console.log(`Skipped ${label} | primary model changed after preview`);
        skipped += 1;
        continue;
      }

      const backupFile = path.join(backupDir, `vapi_llm_${timestamp}_${encodeURIComponent(id)}.json`);
      await fs.writeFile(backupFile, JSON.stringify({
        assistantId: id,
        assistantName: current.name,
        model: current.model,
      }, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });

      if (!isFirstPatchAttempt) await delay(PATCH_DELAY_MS);
      isFirstPatchAttempt = false;
      await updateAssistantModel(apiKey, id, current.model, buildTargetModel(current.model));
      console.log(`Updated ${label}`);
      updated += 1;
    } catch (error) {
      console.error(`Failed ${label} | ${error.message}`);
      failed += 1;
    }
  }

  console.log(`\nUpdated: ${updated} | Failed: ${failed} | Skipped: ${skipped} | Audit failures: ${auditFailures}`);
  console.log(`Original model backups: ${backupDir}`);
  if (failed) process.exitCode = 1;
}

main().catch(error => {
  console.error('Error:', error.message);
  process.exitCode = 1;
});
