/**
 * @hyper/effect — idiomatic, opt-in Effect v4 integration for Hyper.
 *
 * Zero overhead when not used. Supports direct `function*` route & middleware
 * handlers, bottom-up service (`R`) & error (`E`) inference, zero-generic
 * `effectProvide(Tag, fn)`, auto-typed `.catchTags()`, Effect Schema -> OpenAPI
 * 3.1/3.2 projection, fiber-interrupting SSE/streaming, and `.withLayer()` tests.
 */

// Plugin, Effect-native Hyper builder, and server lifecycle
export { EffectHyper } from "./hyper.ts"
export { effectPlugin, hyperEffect } from "./plugin.ts"
export { HyperServer, serveEffect, serverLayer } from "./server.ts"
export type {
  EffectAnyHandlerReturn,
  EffectPlugin,
  EffectPluginOptions,
  EffectRouteOpts,
  EffectSubApp,
  EffectVerbCtx,
  EffectVerbHandler,
  ExtractHandlerRequirements,
  ExtractMiddlewareError,
  ExtractMiddlewareProvides,
  ExtractMiddlewareRequirements,
  HyperEffectOptions,
  RouteMiddlewareErrors,
  RouteMiddlewareRequirements,
  RouteProvidedServices,
  ServeEffectTarget,
  TypedEffectErrorMap,
} from "./types.ts"

// Per-route builders & handler wrapper
export { EffectRouteBuilder, effectHandler, effectRoute } from "./route.ts"
export type {
  EffectGeneratorReturn,
  EffectHandlerOptions,
  EffectHandlerReturn,
  ExtractHandlerError,
  NonEffectHandlerReturn,
} from "./route.ts"

// Effect-native middleware & zero-generic context providers
export {
  EFFECT_MIDDLEWARE_BRAND,
  effectMiddleware,
  effectProvide,
  isEffectMiddleware,
  isGeneratorFunction,
} from "./middleware.ts"
export type {
  EffectMiddleware,
  EffectMiddlewareArgs,
  EffectMiddlewareFn,
  EffectProvideArgs,
} from "./middleware.ts"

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
