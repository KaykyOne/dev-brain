export const defaultVpsCodexModel = "gpt-5.6-sol";

export const vpsCodexModels = [
  { id: defaultVpsCodexModel, label: "GPT-5.6 Sol" },
  { id: "gpt-5.6-luna", label: "GPT-5.6 Luna" },
];

/** @param {string} model */
export function incompatibleVpsCodexModel(model) {
  return /^gpt-(?:6|5\.4)(?:\.|-|$)/i.test(model);
}

/** @param {string | null | undefined} model */
export function resolveVpsCodexModel(model) {
  if (!model || model === "__default__" || incompatibleVpsCodexModel(model)) return defaultVpsCodexModel;
  return model;
}
