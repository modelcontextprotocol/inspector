/**
 * Public entry point for core/client, the install-level client config
 * (`client.json`): re-exports the config file path helper. Its types, load and
 * save, and runner helpers are imported from their own modules, so #3214
 * trimmed them from here.
 */

export { getClientConfigFilePath } from "./config.js";
