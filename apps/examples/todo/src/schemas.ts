import * as v from "valibot"

export const CreateTodo = v.object({
  title: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
})

export const TodoParams = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
})
