export const SPONSOR_URL = "https://github.com/sponsors/pontusab"

export interface Sponsor {
  readonly login: string
  readonly name: string
  readonly url: string
  readonly avatarUrl: string
}

export const SPONSORS: readonly Sponsor[] = [
  {
    login: "numman-ali",
    name: "Numman Ali",
    url: "https://github.com/numman-ali",
    avatarUrl:
      "https://avatars.githubusercontent.com/u/35879093?u=b07f815474dbe37098cd17749bce061857e6a717&v=4",
  },
  {
    login: "powerofsoul",
    name: "Munteanu Florin",
    url: "https://github.com/powerofsoul",
    avatarUrl:
      "https://avatars.githubusercontent.com/u/11059508?u=d41b0897ab9f685f04573f19d240bdaf6b03f4ba&v=4",
  },
]
