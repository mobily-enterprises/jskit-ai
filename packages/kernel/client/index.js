export {
  CLIENT_APP_CONFIG_GLOBAL_KEY,
  getClientAppConfig,
  resolveClientAssetMode,
  resolveMobileConfig,
  setClientAppConfig
} from "./appConfig.js";
export { createTextError, registerJskitMessages, setJskitI18n, useJskitText } from "./i18n.js";
export {
  createAsyncModuleRecoveryState,
  dismissAsyncModuleRecovery,
  dynamicImportErrorMessage,
  guardedReloadApp,
  installAsyncModuleRecoveryHandlers,
  isDynamicImportError,
  notifyAsyncModuleLoadError
} from "./asyncModuleRecovery.js";
export {
  resolveClientBootstrapDebugEnabled,
  createSurfaceShellRouter as createShellRouter,
  shellScrollBehavior,
  staysOnSamePage,
  bootstrapClientShellApp
} from "./shellBootstrap.js";
export { DEFAULT_GUARD_EVALUATOR_KEY, isNotFoundRoute } from "./shellRouting.js";
export { createComponentInteractionEmitter } from "./componentInteraction.js";
export { pageHasUnsavedEdits, registerUnsavedEdits } from "./unsavedEdits.js";
