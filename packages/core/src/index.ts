/**
 * @hyper/core — public entry.
 */

export const VERSION: string = "1.0.0"

// Core types
export type {
  AppConfig,
  AppContext,
  BunFileLike,
  BunRouteHandler,
  BunRouteValue,
  BunRoutes,
  EnvConfigLike,
  ErrorRegistry,
  HandlerReturn,
  HttpMethod,
  HyperApp,
  HyperPlugin,
  Infer,
  InternalHandlerCtx,
  InvokeInput,
  InvokeResult,
  Route,
  RouteExample,
  RouteGroup,
  RouteHandler,
  RouteMeta,
  RequestArgs,
  SecurityDefaults,
  TestOverrides,
} from "./types.ts"

// Standard Schema
export type {
  StandardSchemaV1,
  StandardSchemaV1Issue,
  StandardSchemaV1Props,
  StandardSchemaV1Result,
} from "./standard-schema.ts"
export {
  isStandardSchema,
  isThenable,
  parseStandard,
  parseStandardSync,
  SchemaValidationError,
} from "./standard-schema.ts"

// Builder
export { route, RouteBuilder } from "./route.ts"
export type { BuilderState, CallableRoute, HandlerCtx, InferIn } from "./route.ts"

// Middleware
export {
  applyMiddleware,
  compileChain,
  onError,
  onFinish,
  onStart,
  onSuccess,
} from "./middleware.ts"
export type { ChainRunner } from "./middleware.ts"
export type { Middleware, MiddlewareArgs } from "./middleware.ts"

// Composition
export { fromPlainRouter, group, GroupBuilder, lazy } from "./group.ts"
export type { LazyGroup, PlainRouter } from "./group.ts"

// App
export { app } from "./app.ts"

// Chain API — `new Hyper()` / `hyper()`
export { HYPER_BUILDER_BRAND, HYPER_PLUGIN_EXTEND, Hyper, hyper, joinPaths } from "./hyper.ts"
export type {
  HyperBuilderLike,
  HyperOptions,
  HyperPluginExtension,
  ListenOptions,
  PathParams,
  RouteOpts,
  UseArg,
  VerbHandler,
} from "./hyper.ts"

// Client IP
export { clientIp, setClientIp, trackServer } from "./client-ip.ts"
export type { ClientIpOptions } from "./client-ip.ts"

// Content negotiation
export { acceptsEncoding } from "./accept.ts"

// URL
export { requestPathname } from "./url.ts"

// Errors
export { asHyperError, createError, HyperError } from "./error.ts"
export type { HyperErrorInit } from "./error.ts"
export { problem, problemJson } from "./problem.ts"
export type { ErrorFormatter, ProblemInit, ProblemJsonOptions } from "./problem.ts"
export { isClientError } from "./client-error.ts"

// Response helpers
export {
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
  stream,
  text,
  tooManyRequests,
  unauthorized,
  unprocessable,
} from "./response.ts"
export type { SseEvent, SseInit, TypedResponse } from "./response.ts"

// File
export { file } from "./file.ts"
export type { FileOptions } from "./file.ts"

// WebSockets
export type {
  WsCloseCtx,
  WsErrorCtx,
  WsEventCtx,
  WsMessageCtx,
  WsRouteOpts,
  WsServerOptions,
  WsSocket,
  WsSocketData,
} from "./ws.ts"

// Hash / timing-safe
export { etag, timingSafeEqualStr, xxh3 } from "./hash.ts"

// Security
export {
  applyDefaultHeaders,
  assertJsonDepth,
  assertNoProtoKeys,
  DEFAULT_BODY_LIMIT_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  DEFAULT_RESPONSE_HEADERS,
  DEFAULT_SECURITY,
  FORBIDDEN_JSON_KEYS,
  MINIMAL_SECURITY,
  PrototypePollutionError,
  SUPPRESSED_HEADERS,
} from "./security.ts"

// Request
export { parseBodyAuto, parseJsonBody, readBytesBody, readTextBody } from "./request.ts"

// Decorate / derive
export { applyDerive, resolveStaticContext } from "./decorate.ts"
export type { ContextBlueprint, DecorateFactory, DeriveFactory } from "./decorate.ts"

// Env
export {
  EnvParseError,
  getSecretPaths,
  markSecrets,
  parseEnv,
  SECRET_PATHS,
  secret,
  useEnv,
  withEnv,
} from "./env.ts"
export type { EnvConfig } from "./env.ts"

// Type utilities
export type { InferRouterCtx, InferRouterInputs, InferRouterOutputs } from "./infer.ts"

// Resource bundles + examples
export { resource } from "./resource.ts"
export type { ResourceHandlers, ResourceMethod, ResourceOptions } from "./resource.ts"
export { runExamples } from "./example.ts"
export type { ExampleResult } from "./example.ts"

// Projection (OpenAPI / MCP / client manifests)
export {
  projectRoute,
  projectRoutes,
  toClientManifest,
  toMCPManifest,
  toOpenAPI,
} from "./projection.ts"
export type {
  ClientManifest,
  CoreOpenAPIVersion,
  JsonSchemaConverter,
  MCPManifest,
  ManifestConfig,
  MCPTool,
  OpenAPIManifest,
  OpenAPIManifestConfig,
  ProjectedRoute,
  SchemaDescriptor,
} from "./projection.ts"
