/**
 * @hyper/effect — opt-in Effect integration for Hyper.
 *
 * Zero overhead when not used. When opted in via `effectPlugin(...)` or
 * `hyperEffect(...)`, Hyper natively runs Effect handlers, provides Layers
 * and request-scoped services, maps tagged errors to structured HTTP
 * responses, validates with Effect Schema, streams Effect Streams, and
 * interrupts fibers on client disconnect.
 */

// Plugin & Effect-native Hyper builder
export {
  EffectHyper,
  HyperServer,
  effectPlugin,
  hyperEffect,
  serveEffect,
  serverLayer,
} from "./plugin.ts"
export type {
  EffectPlugin,
  EffectPluginOptions,
  EffectRouteOpts,
  EffectVerbHandler,
  ExtractMiddlewareProvides,
  HyperEffectOptions,
  RouteProvidedServices,
  ServeEffectTarget,
} from "./plugin.ts"

// Per-route builders & handler wrapper
export { EffectRouteBuilder, effectHandler, effectRoute } from "./route.ts"
export type { EffectHandlerOptions, EffectHandlerReturn, NonEffectHandlerReturn } from "./route.ts"

// Effect-native middleware
export { EFFECT_MIDDLEWARE_BRAND, effectMiddleware, isEffectMiddleware } from "./middleware.ts"
export type { EffectMiddleware, EffectMiddlewareArgs, EffectMiddlewareFn } from "./middleware.ts"

// Request-scoped Effect services
export { HyperContext, HyperHandlerContext, HyperRequest } from "./services.ts"
export type { HyperRequestServices } from "./services.ts"

// Typed HTTP errors & Cause mapping
export {
  HTTP_ERROR_BRAND,
  HttpError,
  TaggedHttpError,
  causeToResponse,
  httpError,
} from "./errors.ts"
export type {
  EffectErrorMap,
  EffectErrorMapper,
  EffectErrorResult,
  ErrorMappingOptions,
  HttpErrorFields,
  TaggedHttpErrorDefaults,
  TaggedHttpErrorInstance,
} from "./errors.ts"

// Effect Schema ↔ Standard Schema + OpenAPI converter
export { effectSchema, effectSchemaConverter, isEffectSchema, toStandardSchema } from "./schema.ts"
export type {
  EffectDecoderSchema,
  EffectOpenApiConverter,
  EffectOrStandardSchema,
  InferEffectOrStandard,
} from "./schema.ts"

// Effect Stream → HTTP streaming / SSE
export { effectSse, effectStream } from "./stream.ts"
export type { EffectSseEvent } from "./stream.ts"

// Low-level runtime utilities
export { EffectRuntimeHolder, runEffectFast, runEffectWithContext } from "./runtime.ts"
export type { RunEffectOptions } from "./runtime.ts"
