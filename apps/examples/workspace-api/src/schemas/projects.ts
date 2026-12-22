import * as v from "valibot"
import { Id } from "./common.ts"

const Name = v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(100))
const Description = v.pipe(v.string(), v.trim(), v.maxLength(500))

export const ListProjectsQuery = v.object({
  includeArchived: v.optional(
    v.pipe(
      v.picklist(["true", "false"]),
      v.transform((value) => value === "true"),
    ),
    "false",
  ),
})

export const CreateProjectBody = v.object({
  slug: v.pipe(
    v.string(),
    v.trim(),
    v.toLowerCase(),
    v.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase kebab-case"),
    v.minLength(2),
    v.maxLength(48),
  ),
  name: Name,
  description: v.optional(Description, ""),
})

export const UpdateProjectBody = v.pipe(
  v.object({
    name: v.optional(Name),
    description: v.optional(Description),
    archived: v.optional(v.boolean()),
  }),
  v.check((body) => Object.keys(body).length > 0, "Provide at least one field to update"),
)

export const AddMemberBody = v.object({
  userId: Id,
})
