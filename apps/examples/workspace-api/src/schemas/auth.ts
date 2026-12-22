import * as v from "valibot"

const Email = v.pipe(v.string(), v.email(), v.maxLength(255))

export const RegisterBody = v.object({
  email: Email,
  name: v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(120)),
  password: v.pipe(v.string(), v.minLength(8), v.maxLength(128)),
})

export const LoginBody = v.object({
  email: Email,
  password: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
})
