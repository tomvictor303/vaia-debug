const path = require('node:path');
const { fetchVapiAssistants } = require('../utils/vapi_util');

// https://docs.vapi.ai/migrating-from-gpt-4-1
const OPENAI_RETIREMENT_DATE = '2027-01-14';
const RETIRING_OPENAI_MODELS = new Set([
  'gpt-4.1',
  'gpt-4.1-2025-04-14',
  'gpt-4.1-mini',
  'gpt-4.1-mini-2025-04-14',
  'gpt-4o',
  'gpt-4o-2024-08-06',
  'gpt-4o-2024-11-20',
  'gpt-4o-mini',
  'gpt-4o-mini-2024-07-18',
]);

function collectModelUsage(assistants) {
  const groups = new Map();

  for (const assistant of assistants) {
    const config = assistant.model;
    const provider = config?.provider || '(provider not set)';
    const fallbacks = Array.isArray(config?.fallbackModels) ? config.fallbackModels : [];
    const models = [config?.model, ...fallbacks];
    const deprecations = new Map(
      (assistant.modelDeprecations ?? []).map(entry => [entry.slot, entry])
    );

    for (const [index, modelId] of models.entries()) {
      const model = modelId || '(model not set)';
      const key = JSON.stringify([provider, model]);
      if (!groups.has(key)) groups.set(key, { provider, model, assistants: new Map() });

      const members = groups.get(key).assistants;
      if (!members.has(assistant.id)) {
        members.set(assistant.id, { id: assistant.id, name: assistant.name, slots: [] });
      }
      const slot = index === 0 ? 'model' : `model.fallbackModels[${index - 1}]`;
      members.get(assistant.id).slots.push({
        label: index === 0 ? 'primary' : `fallback ${index}`,
        status: deprecations.get(slot),
      });
    }
  }

  return [...groups.values()].sort((first, second) =>
    first.provider.localeCompare(second.provider) || first.model.localeCompare(second.model)
  );
}

function printModelUsage(assistantCount, groups) {
  const affectedAssistants = new Set();
  const retiringGroups = [];

  console.log(`Scanned ${assistantCount} saved Vapi assistant(s).`);
  for (const { provider, model, assistants } of groups) {
    console.log(`\n${provider} | ${model} | ${assistants.size} assistant(s)`);

    if (provider === 'openai' && RETIRING_OPENAI_MODELS.has(model)) {
      retiringGroups.push({ model, count: assistants.size });
      for (const id of assistants.keys()) affectedAssistants.add(id);
    }

    const entries = [...assistants.values()].sort((first, second) =>
      (first.name || first.id).localeCompare(second.name || second.id)
    );
    for (const { id, name, slots } of entries) {
      console.log(`  - ${name || '(unnamed)'} (${id}) [${slots.map(slot => slot.label).join(', ')}]`);
      for (const { label, status } of slots) {
        if (!status) continue;
        const details = [];
        if (status.deprecationDate) details.push(`deprecated ${status.deprecationDate}`);
        if (status.retirementDate) details.push(`retirement ${status.retirementDate}`);
        if (status.replacementModel) details.push(`replacement ${status.replacementModel}`);
        if (status.replacementStatus === 'manual-action-required') details.push('manual action required');
        if (details.length) console.log(`    Vapi status for ${label}: ${details.join(' | ')}`);
      }
    }
  }

  console.log(`\nOpenAI retirement on ${OPENAI_RETIREMENT_DATE} | ${affectedAssistants.size} affected assistant(s)`);
  if (retiringGroups.length === 0) console.log('  None');
  for (const { model, count } of retiringGroups) {
    console.log(`  - ${model} | ${count} assistant(s)`);
  }
}

async function main() {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env'), quiet: true });
  const assistants = await fetchVapiAssistants(process.env.VAPI_API_KEY?.trim());
  printModelUsage(assistants.length, collectModelUsage(assistants));
}

if (require.main === module) {
  main().catch(error => {
    console.error('Error:', error.message);
    process.exitCode = 1;
  });
}

module.exports = { RETIRING_OPENAI_MODELS };
