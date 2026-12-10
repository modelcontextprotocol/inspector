/**
 * Public entry point for core/client, the install-level client config
 * (`client.json`): re-exports its types, local and remote load/save, and the
 * runner helpers so callers import one path.
 */

export type {
  ClientConfig,
  CimdConfig,
  EnterpriseManagedAuthIdpConfig,
} from "./types.js";
export {
  getActiveCimdClientMetadataUrl,
  getActiveEnterpriseManagedAuthIdp,
  isCimdEnabled,
  isEnterpriseManagedAuthEnabled,
} from "./types.js";
export {
  getClientConfigFilePath,
  loadClientConfig,
  parseClientConfig,
  saveClientConfig,
  serializeClientConfig,
} from "./config.js";
export {
  loadClientConfigRemote,
  saveClientConfigRemote,
  type RemoteClientConfigOptions,
} from "./remote.js";
export {
  buildRunnerClientAuthOptions,
  isOAuthCapableServerConfig,
  loadRunnerClientConfig,
  type LoadRunnerClientConfigOptions,
  type RunnerClientConfigOverrides,
} from "./runner.js";
