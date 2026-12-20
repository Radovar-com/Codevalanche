/**
 * The picker's grouping/sources module, restated for the mounted-component
 * harnesses that stub every dependency by name.
 *
 * Same answers as `codevalancheStudioModelPickerGroups.ts`: one group per
 * model (a label with hyphens, underscores and spaces folded alike, or one
 * cloud model id across providers: "codex:gpt-6-sol" and "openai:gpt-6-sol")
 * whose `preferred` is the selected variant, else the default's, else the
 * first, among the variants `canRun` lets run when any does; one source per
 * DISTINCT runnable connection (the binding's driver and account), read from a
 * variant's connected accounts, else the variant itself, each with the short
 * connection name the row's disclosure lists, named by the binding (owner,
 * 12 Oct 2026); the binding label names the source, then the bound account;
 * every row names the source (owner, 11 Oct 2026). The real module is
 * unit-tested against real fixtures in
 * `codevalanche-studio-model-picker-source.test.mts` and
 * `codevalanche-studio-model-picker-distinct-sources.test.mts`; this stub exists so the
 * mounted suites do not have to compile the identity registry and the
 * localization runtime to render a row.
 */
export const MODEL_PICKER_GROUPS_STUB = `
  const SOURCE_LABELS = {
    codex: "ChatGPT subscription",
    "anthropic-cli": "Claude subscription",
    "zai-plan": "Z.ai subscription",
    openai: "API key · OpenAI",
    anthropic: "API key · Anthropic",
    deepseek: "API key · DeepSeek",
    moonshot: "API key · Kimi",
    gemini: "Gemini CLI",
    "creator-local": "Local",
    lmstudio: "Local · LM Studio",
  };
  const LOCAL_PROVIDERS = new Set(["creator-local", "lmstudio", "openai-compatible-local"]);
  const DRIVER_ALIASES = { claude: "anthropic-cli", "claude-cli": "anthropic-cli" };
  const bindingIdentity = (model) => {
    const bound = model.modelChoice?.driverId;
    return { ...model, provider: bound ? DRIVER_ALIASES[bound] || bound : model.provider };
  };
  exports.getCodevalancheStudioModelDriverId = (model) => model.provider || "openai";
  exports.getCodevalancheStudioModelSourceKind = (model) => ["codex", "anthropic-cli", "zai-plan"].includes(model.provider) ? "subscription" : LOCAL_PROVIDERS.has(model.provider) ? "local" : "api-key";
  exports.getCodevalancheStudioModelSourceLabel = (model) => SOURCE_LABELS[model.provider || "openai"] || "API key · " + model.provider;
  exports.formatCodevalancheStudioModelSourceLabel = exports.getCodevalancheStudioModelSourceLabel;
  exports.sanitizeCodevalancheModelPickerTestId = (value) =>
    value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  exports.buildCodevalancheStudioModelPickerGroups = (models, selectedModelId, defaultModelId, options = {}) => {
    const groups = [];
    for (const model of models) {
      const key = model.label.trim().replace(/[\\s_-]+/g, " ").toLowerCase();
      const colon = model.id.indexOf(":");
      const slug = colon > 0 && !LOCAL_PROVIDERS.has(model.provider) ? model.id.slice(colon + 1).toLowerCase() : null;
      const existing = groups.find((group) => group.id === key || (slug !== null && group.slugs.includes(slug)));
      if (existing) {
        existing.variants.push(model);
        if (slug !== null) existing.slugs.push(slug);
      } else groups.push({ id: key, label: model.label, preferred: model, variants: [model], slugs: slug === null ? [] : [slug] });
    }
    for (const group of groups) {
      const runnable = options.canRun ? group.variants.filter(options.canRun) : group.variants;
      const candidates = runnable.length > 0 ? runnable : group.variants;
      group.preferred = candidates.find((model) => model.id === selectedModelId)
        || candidates.find((model) => model.id === defaultModelId)
        || candidates[0];
    }
    return groups;
  };
  exports.listCodevalancheStudioModelPickerGroupSources = (group, selectedModelId, options = {}) => {
    const slots = [];
    const offer = (key, rank, source) => {
      const slot = slots.find((candidate) => candidate.key === key);
      if (!slot) slots.push({ key, rank, source });
      else if (rank < slot.rank) Object.assign(slot, { rank, source });
    };
    for (const variant of group.variants) {
      if (options.canRun && !options.canRun(variant)) continue;
      const identity = bindingIdentity(variant);
      const connections = variant.connections || [];
      const kind = exports.getCodevalancheStudioModelSourceKind(identity);
      const sourceLabel = exports.getCodevalancheStudioModelSourceLabel(identity);
      const connectionLabel = sourceLabel;
      const driver = identity.provider || "openai";
      const rank = variant.id === group.preferred?.id ? 0 : variant.id === selectedModelId ? 1 : 2;
      if (connections.length === 0) {
        offer(driver + "::" + (variant.modelChoice?.connectionId ?? ""), rank,
          { id: variant.id, kind, variant, connectionId: null, label: sourceLabel, detail: null, connectionLabel, isActive: variant.id === selectedModelId });
        continue;
      }
      const bound = variant.modelChoice?.connectionId ?? null;
      for (const connection of connections) {
        offer(driver + "::" + connection.connectionId, rank, {
          id: variant.id + "::" + connection.connectionId, kind, variant, connectionId: connection.connectionId,
          label: connection.alias, detail: sourceLabel,
          connectionLabel: connections.length > 1 ? connectionLabel + " · " + connection.alias : connectionLabel,
          isActive: variant.id === selectedModelId && connection.connectionId === bound,
        });
      }
    }
    return slots.map((slot) => slot.source);
  };
  exports.findCodevalancheStudioModelPickerBoundSource = (group, sources) => {
    const bound = group.preferred.modelChoice?.connectionId ?? null;
    return sources.find((source) => source.variant.id === group.preferred.id
      && (source.connectionId === null || source.connectionId === bound)) ?? null;
  };
  exports.resolveCodevalancheStudioModelPickerSourceLine = (model, bound) => bound ? bound.connectionLabel : exports.getCodevalancheStudioModelSourceLabel(bindingIdentity(model));
  exports.getCodevalancheStudioModelBindingSourceLabel = (model) => {
    const bound = (model.connections || []).find((connection) => connection.connectionId === model.modelChoice?.connectionId);
    const sourceLabel = exports.getCodevalancheStudioModelSourceLabel(bindingIdentity(model));
    return bound ? sourceLabel + " · " + bound.alias : sourceLabel;
  };
`
