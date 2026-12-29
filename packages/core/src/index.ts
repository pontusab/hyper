/**
 * `@hyper/core` — Web Standards HTTP framework with native speed per platform.
 */

export { VERSION } from "./routing/hyper.ts"

// Core types & augmentation surfaces
export type {
  AppConfig,
  AppContext,
  AppLike,
  BunDevelopmentOptions,
  BunFileLike,
  BunRouteHandler,
  BunRouteValue,
  BunRoutes,
  ErrorRegistry,
  GroupConfigEntry,
  HandlerReturn,
  HtmlBundleLike,
  HttpMethod,
  HyperApp,
  Infer,
  InternalHandlerCtx,
  PageEntry,
  PageRuntime,
  PlainRouterConfig,
  RequestArgs,
  Route,
  RouteCapabilities,
  RouteExample,
  RouteGroup,
  RouteHandler,
  RouteMeta,
  ValidationErrorArgs,
  ValidationErrorHandler,
} from "./types.ts"

// Runtime
export { app } from "./runtime/app.ts"
export { page } from "./runtime/pages.ts"
export {
  AUTH_MIDDLEWARE_TAGS,
  type ChainRunner,
  type HyperErrorPayload,
  type Middleware,
  type MiddlewareArgs,
  type TypedMiddleware,
  applyMiddleware,
  compileChain,
  middlewareTag,
  onError,
  onFinish,
  onStart,
  onSuccess,
  tagMiddleware,
} from "./runtime/middleware.ts"
export type { HyperPlugin } from "./runtime/plugins.ts"
export type { ListenOptions, StartupMode } from "./runtime/server.ts"

// Routing
export {
  HYPER_BUILDER_BRAND,
  HYPER_PLUGIN_EXTEND,
  Hyper,
  hyper,
  type HyperBuilderLike,
  type HyperContextExtension,
  type HyperOptions,
  type HyperPluginExtension,
  type InferSchema,
  type MountHandler,
  type MountOptions,
  type PathParams,
  type RouteDef,
  type RouteMap,
  type RouteOpts,
  type UseArg,
  type VerbHandler,
  type WsRouteDef,
} from "./routing/hyper.ts"
export type {
  AttachErrorsToRouteMap,
  MergeCtx,
  MergeMwCtx,
  MergeRespMaps,
  MiddlewareCtx,
  MiddlewareErrors,
  MiddlewareListCtx,
  MiddlewareListErrors,
  ResolveRouteOutput,
  RouteOptsCtx,
  RouteOptsErrors,
} from "./routing/route-map.ts"
export { unwrapComposedSchemas } from "./routing/group-guard.ts"
export {
  RouteBuilder,
  type BuilderState,
  type HandlerCtx,
  type InferIn,
  type TypedRoute,
} from "./routing/route.ts"
export * as route from "./routing/verbs.ts"
export {
  GroupBuilder,
  type GroupBuilderLike,
  type GroupGuardOptions,
  type GroupGuardTypes,
  type GroupVerbHandler,
  fromPlainRouter,
  group,
  joinPaths,
  lazy,
  type LazyGroup,
  type PlainRouter,
} from "./routing/group.ts"
export {
  resource,
  type ResourceHandlers,
  type ResourceMethod,
  type ResourceOptions,
} from "./routing/resource.ts"

export { platform } from "@hyper/core/platform"
export { WebCookieMap } from "./platform/cookies.ts"
export type {
  AsyncStoreLike,
  CookieDeleteOptions,
  CookieInit,
  CookieMapLike,
  CookieSameSite,
  CookieSetOptions,
  PlatformDriver,
} from "./platform/types.ts"
export {
  type DeferredTask,
  MAX_DEFERRED_PER_REQUEST,
  originalRequest,
  setDeferredTracker,
} from "./runtime/context.ts"

// HTTP Primitives
export {
  BODY_RUNTIME,
  DEFAULT_MAX_FORM_FIELDS,
  type FormDataToObjectOptions,
  deriveRequest,
  formDataToObject,
  limitBody,
  parseBodyAuto,
  parseJsonBody,
  payloadTooLarge,
  readBytesBody,
  readTextBody,
} from "./http/request.ts"
export type { DeriveRequestOptions } from "./platform/types.ts"
export {
  type SseEvent,
  type SseInit,
  type SseResponse,
  type TypedResponse,
  accepted,
  badRequest,
  coerce,
  conflict,
  created,
  errorResponse,
  forbidden,
  html,
  jsonResponse,
  noContent,
  notFound,
  ok,
  redirect,
  sse,
  sseJson,
  stream,
  text,
  tooManyRequests,
  unauthorized,
  unprocessable,
} from "./http/response.ts"
export { acceptsEncoding } from "./http/accept.ts"
export { type ClientIpOptions, clientIp, setClientIp, trackServer } from "./http/client-ip.ts"
export { type FileOptions, file } from "./http/file.ts"
export {
  generateRequestId,
  getRequestId,
  isSafeRequestId,
  resolveRequestId,
  setRequestId,
} from "./http/request-id.ts"
export { requestPathname } from "./http/url.ts"
export {
  WS_RUNTIME,
  type WsCloseCtx,
  type WsErrorCtx,
  type WsEventCtx,
  type WsMessageCtx,
  type WsRouteOpts,
  type WsServerOptions,
  type WsSocket,
  type WsSocketData,
} from "./http/ws.ts"

// Security & Errors
export {
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_RESPONSE_HEADERS,
  DEFAULT_SECURITY,
  FORBIDDEN_JSON_KEYS,
  MINIMAL_SECURITY,
  PrototypePollutionError,
  STRICT_SECURITY,
  SUPPRESSED_HEADERS,
  type SecurityDefaults,
  applyDefaultHeaders,
  assertJsonDepth,
  assertNoProtoKeys,
} from "./security/defaults.ts"
export { type HyperErrorInit, HyperError, asHyperError, createError } from "./security/error.ts"
export {
  ERROR_FORMAT_SYMBOL,
  type ErrorFormatter,
  type ProblemInit,
  type ProblemJsonOptions,
  problem,
  problemJson,
} from "./security/problem.ts"
export { errorWireStatus, isClientError } from "./security/client-error.ts"
export { etag, timingSafeEqualStr, xxh3 } from "./security/hash.ts"
export { timeoutError, withTimeout } from "./security/timeout.ts"

// Schema & Context
export {
  type StandardSchemaV1,
  type StandardSchemaV1Issue,
  type StandardSchemaV1Props,
  type StandardSchemaV1Result,
  SchemaValidationError,
  isStandardSchema,
  isThenable,
  parseStandard,
  parseStandardSync,
} from "./schema/standard.ts"
export {
  ENV_PLUGIN_NAME,
  EnvParseError,
  SECRET_PATHS,
  type EnvConfig,
  type EnvConfigLike,
  currentEnv,
  defineEnv,
  getSecretPaths,
  markSecrets,
  parseEnv,
  secret,
  useEnv,
  withEnv,
} from "./schema/env.ts"
export { type DecorateFactory, type DeriveFactory, decorate, derive } from "./schema/context.ts"
export { type ValidateResponsesOptions, validateResponses } from "./schema/response-validation.ts"

// Standalone Tooling
export { type InvokeInput, type InvokeResult, invoke } from "./tooling/invoke.ts"
export { type TestOverrides, testApp } from "./tooling/test.ts"
export {
  type ClientManifest,
  type CoreOpenAPIVersion,
  type JsonSchemaConverter,
  type MCPManifest,
  type MCPTool,
  type ManifestConfig,
  type OpenAPIManifest,
  type OpenAPIManifestConfig,
  type OpenAPIOperation,
  type OpenAPIParam,
  type ProjectedRoute,
  type RouteSource,
  type SchemaDescriptor,
  projectRoute,
  projectRoutes,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "./tooling/projection.ts"
export { type ExampleResult, runExamples } from "./tooling/example.ts"
export type {
  InferRouterCtx,
  InferRouterInputs,
  InferRouterOutputs,
  RouterLike,
} from "./tooling/infer.ts"
