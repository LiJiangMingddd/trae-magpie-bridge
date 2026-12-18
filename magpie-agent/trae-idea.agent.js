// Trae (JetBrains IDEA plugin) as a magpie agent.
// The local bridge (<repo>\agent-bridge.mjs) reads this file's config
// (model / baseURL / apiKey) and sends Trae's model calls to magpie's gateway.
// Picking a model on magpie's Agents page writes it here.
export const agent = {
  id: "trae-idea",
  name: "Trae (JetBrains IDEA)",
  config: "~/.trae-magpie-bridge/config.json",
  model: "model",
  dir: "~/AppData/Roaming/JetBrains/IntelliJIdea2025.3/plugins/marscode",
  ua: ["TraeClient", "trae-idea"],
  notice: "Trae IDEA reads this config through the local bridge: restart the bridge (agent-bridge.mjs) to use the new model.",
}

export function connect({ gateway }) {
  return {
    "baseURL": gateway.v1,
    "apiKey": gateway.key,
  }
}
