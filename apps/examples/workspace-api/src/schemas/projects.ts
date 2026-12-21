import { z } from "zod"

export const ListProjectsQuery = z.object({
  includeArchived: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
})

export const CreateProjectBody = z.object({
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "Slug must be lowercase kebab-case")
    .min(2)
    .max(48),
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().max(500).default(""),
})

export const UpdateProjectBody = z
  .object({
    name: z.string().trim().min(2).max(100).optional(),
    description: z.string().trim().max(500).optional(),
    archived: z.boolean().optional(),
  })
  .refine((v) => Object.keys(v).length > 0, {
    message: "Provide at least one field to update",
  })

export const AddMemberBody = z.object({
  userId: z.string().min(1),
})
