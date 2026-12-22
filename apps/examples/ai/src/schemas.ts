import * as v from "valibot"

export const CreateNote = v.object({
  title: v.pipe(v.string(), v.minLength(1)),
  content: v.string(),
})

export const SearchQuery = v.object({
  q: v.pipe(v.string(), v.minLength(1)),
})
