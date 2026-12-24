export type ClientLogger = {
  info: (...args: any[]) => void;
  warn: (...args: any[]) => void;
  error: (...args: any[]) => void;
  debug: (...args: any[]) => void;
  isDebugEnabled?: boolean;
};

export * from "./asyncModuleRecovery";
export * from "./i18n";

export const DEFAULT_GUARD_EVALUATOR_KEY: "__JSKIT_WEB_SHELL_GUARD_EVALUATOR__";

/** Whether the route is the application's Not found page, the fallback route createShellRouter marks. */
export function isNotFoundRoute(
  route: { matched?: readonly { meta?: Record<string, any> }[] } | null | undefined
): boolean;

/** The globalThis key the client app config is kept under. */
export const CLIENT_APP_CONFIG_GLOBAL_KEY: "__JSKIT_CLIENT_APP_CONFIG__";

/** Sets the client app config getClientAppConfig answers, as a test or the generated bootstrap does; anything but an object sets none. */
export function setClientAppConfig(source?: Record<string, any>): Readonly<Record<string, any>>;
export function getClientAppConfig(): Readonly<Record<string, any>>;
export function resolveMobileConfig(appConfig?: Record<string, any>): Readonly<Record<string, any>>;
export function resolveClientAssetMode(appConfig?: Record<string, any>): string;
export function resolveClientBootstrapDebugEnabled(options?: {
  env?: Record<string, any>;
  debugEnabled?: boolean;
  debugEnvKey?: string;
}): boolean;

export function shellScrollBehavior(to: any, from: any, savedPosition: any): any;
/** Whether two locations are the same page: the same path, or two children (tabs, sub-views) of one page record. */
export function staysOnSamePage(to: any, from: any): boolean;

export function createShellRouter(options: {
  createRouter: (options: { history?: any; routes: any[]; scrollBehavior?: (to: any, from: any, savedPosition: any) => any }) => any;
  history: any;
  routes: any[];
  surfaceRuntime: any;
  surfaceMode: string;
  /**
   * Replaces the not-found route built from notFoundComponent; one of the two is needed. It keeps a name and a
   * :pathMatch param, as the shell opens it at an address a guard evaluator answers `{ allow: false, notFound: true }`.
   */
  fallbackRoute?: any;
  notFoundComponent?: any;
  guard?:
    | false
    | ((to: any) => any)
    | {
        webRootAllowed?: "yes" | "no";
        guardEvaluatorKey?: string;
        authenticatedPolicy?: string;
        publicPolicy?: string;
      };
  /** Defaults to shellScrollBehavior; pass your own function, or false for none. */
  scrollBehavior?: false | ((to: any, from: any, savedPosition: any) => any);
}): Readonly<{
  router: any;
  activeRoutes: readonly any[];
  fallbackRoute: any;
}>;

export function bootstrapClientShellApp(options: {
  createApp: (rootComponent: any) => any;
  rootComponent: any;
  appConfig?: Record<string, any>;
  appPlugins?: any[];
  i18n?: any;
  pinia: any;
  queryClient: any;
  router: any;
  bootClientModules: (context: any) => Promise<any>;
  surfaceRuntime: any;
  surfaceMode: string;
  env?: Record<string, any>;
  fallbackRoute?: any;
  logger?: ClientLogger;
  /** Its isDebugEnabled decides whether bootstrap builds debug payloads; without it, debug is enabled. */
  createBootstrapLogger?: (options: {
    env?: Record<string, any>;
    logger: ClientLogger;
    debugEnabled?: boolean;
    debugEnvKey?: string;
  }) => ClientLogger;
  debugEnabled?: boolean;
  debugEnvKey?: string;
  debugMessage?: string;
  onAfterModulesBootstrapped?: (context: any) => void | Promise<void>;
  onAfterRouterReady?: (context: any) => void | Promise<void>;
  mountSelector?: string;
}): Promise<
  Readonly<{
    app: any;
    router: any;
    clientBootstrap: any;
    logger: Required<ClientLogger>;
    debugEnabled: boolean;
  }>
>;

export function createComponentInteractionEmitter(
  emit: (eventName: string, payload: any) => void
): Readonly<{
  emitInteraction: (type: string, payload?: Record<string, any>) => void;
  invokeAction: (actionName: string, payload: any, callback?: () => Promise<any> | any) => Promise<void>;
}>;

/** Adds a form's unsaved-edits check to the page's; the function it answers removes it. */
export function registerUnsavedEdits(check: () => boolean): () => void;

/** Whether any form on the page holds edits the person has not saved. */
export function pageHasUnsavedEdits(): boolean;
