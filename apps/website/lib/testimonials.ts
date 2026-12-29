/** Static homepage quotes from public posts about Hyper. */

export interface TweetMedia {
  readonly src: string
  readonly width: number
  readonly height: number
  readonly alt: string
}

export interface TweetTestimonial {
  readonly kind: "tweet"
  readonly id: string
  readonly url: string
  readonly name: string
  readonly handle: string
  readonly avatar: string
  readonly verified: boolean
  readonly date: string
  readonly text: string
  readonly replyingTo?: string
  readonly media?: readonly TweetMedia[]
  readonly replies: number
  readonly reposts: number
  readonly likes: number
  readonly views: number
}

export interface CommunityTestimonial {
  readonly kind: "community"
  readonly id: string
  readonly url: string
  readonly name: string
  readonly handle: string
  readonly date: string
  readonly text: string
}

export type Testimonial = TweetTestimonial | CommunityTestimonial

export const TESTIMONIALS: readonly Testimonial[] = [
  {
    kind: "tweet",
    id: "2135109506111824162",
    url: "https://x.com/gabimoncha/status/2135109506111824162",
    name: "Gabriel Moncha",
    handle: "gabimoncha",
    avatar: "/testimonials/gabimoncha.jpg",
    verified: true,
    date: "Dec 21",
    text: "rewrote our backend in Hyper by @pontusab and benchmarked it vs @saltyAom's @elysiaJS",
    media: [
      {
        src: "/testimonials/gabimoncha-2135109506111824162-0.jpg",
        width: 1460,
        height: 1416,
        alt: "Gabriel Moncha's Hyper vs Elysia throughput benchmark",
      },
      {
        src: "/testimonials/gabimoncha-2135109506111824162-1.jpg",
        width: 1456,
        height: 1470,
        alt: "Gabriel Moncha's Hyper vs Elysia latency and memory benchmark",
      },
    ],
    replies: 9,
    reposts: 0,
    likes: 37,
    views: 9754,
  },
  {
    kind: "tweet",
    id: "2135777742238949881",
    url: "https://x.com/jesusfranco/status/2135777742238949881",
    name: "Yeshuah Franco",
    handle: "jesusfranco",
    avatar: "/testimonials/jesusfranco.jpg",
    verified: true,
    date: "Dec 23",
    text: "Love the DX and single-source-of-truth routing, since Hyper is Bun-nativ, is there any appetite for a Cloudflare first class support via workerd/Fetch adapter layer?",
    replyingTo: "pontusab",
    replies: 0,
    reposts: 0,
    likes: 0,
    views: 66,
  },
  {
    kind: "tweet",
    id: "2136047990481776812",
    url: "https://x.com/bytaesu/status/2136047990481776812",
    name: "Taesu",
    handle: "bytaesu",
    avatar: "/testimonials/bytaesu.png",
    verified: true,
    date: "Dec 24",
    text: "https://hyperjs.ai/docs/packages/better-auth\n\nIf you’re looking for a hobby project over Christmas, how about trying Hyper x Better Auth ??\n\nThe integration looks really clean 👀",
    replies: 1,
    reposts: 0,
    likes: 11,
    views: 2938,
  },
  {
    kind: "tweet",
    id: "2136036849206657069",
    url: "https://x.com/hugorcd/status/2136036849206657069",
    name: "Hugo",
    handle: "hugorcd",
    avatar: "/testimonials/hugorcd.jpg",
    verified: true,
    date: "Dec 24",
    text: "Wow, I’m really proud to see evlog supported by this magnificent project from day one!\n\nhttps://hyperjs.ai/docs/packages/evlog",
    replies: 2,
    reposts: 1,
    likes: 32,
    views: 3040,
  },
  {
    kind: "tweet",
    id: "2137568003135086801",
    url: "https://x.com/stretchcloud/status/2137568003135086801",
    name: "Prasenjit Sarkar",
    handle: "stretchcloud",
    avatar: "/testimonials/stretchcloud.jpg",
    verified: true,
    date: "Dec 28",
    text: "hyper optimize launched this week for Bun projects. It flags blocking I/O, N+1 queries, and bad allocations with diffs attached, blocks CI before a bad build ships, and leaves the actual rewriting to an agent that only fires through MCP once a problem is already confirmed.\n\nThat ordering matters more than it looks. The current wave of AI code review, CodeRabbit, Qodo, Greptile, reads a pull request after it's written and leaves comments a human still has to act on. hyper optimize inverts it: static analysis finds the problem deterministically first, and the model is only invoked to apply a narrow fix once something real has been confirmed, not to read an entire diff and guess what matters.\n\nIt's the same split Tirion makes for test verification and Momentic's Mo makes for QA: let a fast, deterministic system do detection, and spend the expensive model call only on the piece that actually needs judgment. Three different categories, the same lesson arriving on its own in each one. When a tool call costs money and a context window has a hard ceiling, nobody can afford to point a frontier model at a whole codebase just to find one missing await.\n\nBun's own trajectory is the quieter story underneath this. A build and quality tool shipping Bun native, not a Node compatibility shim, says something about which runtime agentic tooling is choosing to target first going into 2027.\n\nhttps://x.com/pontusab/status/2137526502824755432",
    replies: 0,
    reposts: 0,
    likes: 1,
    views: 99,
  },
  {
    kind: "tweet",
    id: "2137793749442818330",
    url: "https://x.com/i_am_brennan/status/2137793749442818330",
    name: "Brennan McEachran 👨‍🚀",
    handle: "i_am_brennan",
    avatar: "/testimonials/i_am_brennan.jpg",
    verified: true,
    date: "Dec 29",
    text: "I set 6.3 Astra on persistent mode. Asked it to migrate to @pontusab's Hyper framework and benchmark.\n\nI told it to not just do a hackjob but to verify against a full docs read and audit... to make sure we did it properly.\n\nThe results are shocking. I've now told it I don't believe it and need it to prove it's being truethful and didn't break things",
    media: [
      {
        src: "/testimonials/i_am_brennan-2137793749442818330-0.jpg",
        width: 716,
        height: 125,
        alt: "Brennan McEachran's Hyper migration benchmark notes",
      },
    ],
    replies: 0,
    reposts: 0,
    likes: 3,
    views: 607,
  },
  {
    kind: "tweet",
    id: "2135024821063037017",
    url: "https://x.com/jeffbruchado/status/2135024821063037017",
    name: "Jeff Bruchado",
    handle: "jeffbruchado",
    avatar: "/testimonials/jeffbruchado.jpg",
    verified: true,
    date: "Dec 21",
    text: "zero deps also means nothing new in the lockfile to audit the next time some npm package gets hijacked",
    replyingTo: "pontusab",
    replies: 0,
    reposts: 0,
    likes: 2,
    views: 293,
  },
  {
    kind: "tweet",
    id: "2135025013061255661",
    url: "https://x.com/dwhitedesign/status/2135025013061255661",
    name: "Daniel White",
    handle: "dwhitedesign",
    avatar: "/testimonials/dwhitedesign.jpg",
    verified: true,
    date: "Dec 21",
    text: "dude this is crazyyy, love the site btw !!",
    replyingTo: "pontusab",
    replies: 1,
    reposts: 0,
    likes: 1,
    views: 779,
  },
  {
    kind: "tweet",
    id: "2135029282087092528",
    url: "https://x.com/mubshrx/status/2135029282087092528",
    name: "Mubashir",
    handle: "mubshrx",
    avatar: "/testimonials/mubshrx.jpg",
    verified: true,
    date: "Dec 21",
    text: "okay, this is from Pontus, so I am gonna try this",
    replyingTo: "pontusab",
    replies: 1,
    reposts: 0,
    likes: 1,
    views: 503,
  },
  {
    kind: "tweet",
    id: "2135759415752208477",
    url: "https://x.com/ahm0xc/status/2135759415752208477",
    name: "Ahmed | ChainOS.run",
    handle: "ahm0xc",
    avatar: "/testimonials/ahm0xc.jpg",
    verified: true,
    date: "Dec 23",
    text: "µs/req before you install is great, more registries should do this. What hardware are the numbers measured on?",
    replyingTo: "pontusab",
    replies: 0,
    reposts: 0,
    likes: 2,
    views: 85,
  },
  {
    kind: "tweet",
    id: "2135764601157411212",
    url: "https://x.com/joulsounet/status/2135764601157411212",
    name: "Joulse",
    handle: "joulsounet",
    avatar: "/testimonials/joulsounet.jpg",
    verified: true,
    date: "Dec 23",
    text: "Wish npm did this by default",
    replyingTo: "pontusab",
    replies: 1,
    reposts: 0,
    likes: 1,
    views: 92,
  },
  {
    kind: "tweet",
    id: "2135780167821975924",
    url: "https://x.com/jasurxyz/status/2135780167821975924",
    name: "Jasur",
    handle: "jasurxyz",
    avatar: "/testimonials/jasurxyz.jpg",
    verified: true,
    date: "Dec 23",
    text: "Are you planning to maintain this framework long-term? We were planning to migrate to Nest.js but I'm very tempted to go with this but uncertain if this will be maintained long-term...",
    replyingTo: "pontusab",
    replies: 1,
    reposts: 0,
    likes: 0,
    views: 74,
  },
  {
    kind: "tweet",
    id: "2135103968556839020",
    url: "https://x.com/nafiz_mahmud_99/status/2135103968556839020",
    name: "Nafiz M. 🌐",
    handle: "nafiz_mahmud_99",
    avatar: "/testimonials/nafiz_mahmud_99.jpg",
    verified: false,
    date: "Dec 21",
    text: "I have been using Next.is server actions for back-end but I will check Hyper out.",
    replyingTo: "pontusab",
    replies: 0,
    reposts: 0,
    likes: 0,
    views: 23,
  },
  {
    kind: "tweet",
    id: "2135245735730012373",
    url: "https://x.com/PunGrumpy/status/2135245735730012373",
    name: "Noppakorn Kaewsalabnil",
    handle: "PunGrumpy",
    avatar: "/testimonials/PunGrumpy.jpg",
    verified: true,
    date: "Dec 22",
    text: "what if hyper combo with @turborepo ⚡️⚡️⚡️",
    replyingTo: "pontusab",
    replies: 0,
    reposts: 0,
    likes: 0,
    views: 26,
  },
  {
    kind: "community",
    id: "cheapinfra-hyper",
    url: "https://cheapinfra-resources.wyrdwerk.com/",
    name: "CheapInfra Community",
    handle: "cheapinfra",
    date: "Dec 22",
    text: "Hyper is an open-source (MIT), Bun-native TypeScript API framework distributed as source you own: bun create hyper scaffolds an app and hyper add copies components into src/hyper/ instead of locking them in node_modules. One route declaration projects to the runtime, an OpenAPI 3.1/3.2 document, a typed RPC client and an MCP server.",
  },
]
