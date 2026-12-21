import { z } from "zod"

export const RegisterBody = z.object({
  email: z.string().email().max(255),
  name: z.string().trim().min(2).max(120),
  password: z.string().min(8).max(128),
})

export const LoginBody = z.object({
  email: z.string().email().max(255),
  password: z.string().min(1).max(128),
})
