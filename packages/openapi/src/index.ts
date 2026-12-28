/**
 * @hyper/openapi — OpenAPI 3.1 / 3.2 serializer + Scalar API Reference for Hyper apps.
 *
 *   import { openapiHandlers } from "@hyper/openapi"
 *   const oa = openapiHandlers(app, { title: "My API", converters: [...] })
 *   // Then mount oa.spec at /openapi.json and oa.docs at /docs.
 *
 * SchemaConverter is pluggable — see @hyper/openapi-zod / -valibot / -arktype.
 */

export {
  fallbackConverter,
  firstConverter,
  isStandardSchema,
  standardJsonSchemaConverter,
  stripJsonSchemaDialect,
} from "./converter.ts"
export type { JsonSchema, SchemaConverter } from "./converter.ts"
export { generate } from "./generate.ts"
export type {
  GenerateConfig,
  OpenAPIDoc,
  OpenAPIOperation,
  OpenAPIParam,
  OpenAPISecurityRequirement,
  OpenAPISecurityScheme,
  OpenAPITag,
  OpenAPIVersion,
} from "./generate.ts"
export { openapiHandlers } from "./plugin.ts"
export type { OpenApiPluginConfig, OpenApiUi } from "./plugin.ts"
export { DEFAULT_SCALAR_CDN_URL, scalarHtml } from "./scalar.ts"
export type { ScalarHtmlOptions, ScalarTheme } from "./scalar.ts"
export { swaggerHtml } from "./swagger.ts"
export type { SwaggerHtmlOptions } from "./swagger.ts"
