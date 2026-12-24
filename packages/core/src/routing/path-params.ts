/**
 * Compile-time route path parameter extraction (`:param` and `*` wildcard keys).
 */

type ParamChar =
  | "a"
  | "b"
  | "c"
  | "d"
  | "e"
  | "f"
  | "g"
  | "h"
  | "i"
  | "j"
  | "k"
  | "l"
  | "m"
  | "n"
  | "o"
  | "p"
  | "q"
  | "r"
  | "s"
  | "t"
  | "u"
  | "v"
  | "w"
  | "x"
  | "y"
  | "z"
  | "A"
  | "B"
  | "C"
  | "D"
  | "E"
  | "F"
  | "G"
  | "H"
  | "I"
  | "J"
  | "K"
  | "L"
  | "M"
  | "N"
  | "O"
  | "P"
  | "Q"
  | "R"
  | "S"
  | "T"
  | "U"
  | "V"
  | "W"
  | "X"
  | "Y"
  | "Z"
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "_"

type TakeIdent<S extends string, Acc extends string = ""> = S extends `${infer C}${infer Rest}`
  ? C extends ParamChar
    ? TakeIdent<Rest, `${Acc}${C}`>
    : [Acc, S]
  : [Acc, ""]

type SegParams<Seg extends string> = Seg extends `${string}:${infer After}`
  ? TakeIdent<After> extends [infer Name extends string, infer Rest extends string]
    ? Name extends ""
      ? SegParams<Rest>
      : Name | SegParams<Rest>
    : never
  : never

type WalkPath<P extends string> = P extends `/${infer Rest}`
  ? WalkPath<Rest>
  : P extends `${infer Head}/${infer Tail}`
    ? (Head extends `*${string}` ? "*" : SegParams<Head>) | WalkPath<Tail>
    : P extends `*${string}`
      ? "*"
      : SegParams<P>

/** Extract named `:param` and `*` wildcard keys from a route path literal. */
export type PathParams<P extends string> = [WalkPath<P>] extends [never]
  ? Record<string, never>
  : { [K in WalkPath<P>]: string }
