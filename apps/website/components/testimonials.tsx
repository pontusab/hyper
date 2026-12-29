import { TESTIMONIALS, type CommunityTestimonial, type TweetTestimonial } from "@/lib/testimonials"

const TOKEN = /(@[A-Za-z0-9_]+|https?:\/\/[^\s]+)/g

function XLogo({ className }: { readonly className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  )
}

function VerifiedBadge() {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-label="Verified account"
      className="size-3.5 shrink-0 text-[#1d9bf0]"
    >
      <path
        fill="currentColor"
        d="M12 2.2 14.1 4l2.7-.3 1.2 2.4 2.5 1.1-.3 2.7L21.8 12l-1.6 2.1.3 2.7-2.5 1.1-1.2 2.4-2.7-.3L12 21.8 9.9 20l-2.7.3-1.2-2.4-2.5-1.1.3-2.7L2.2 12l1.6-2.1-.3-2.7 2.5-1.1 1.2-2.4 2.7.3L12 2.2Zm-1.1 13.3 5.2-5.2-1.2-1.2-4 4-1.8-1.8-1.2 1.2 3 3Z"
      />
    </svg>
  )
}

function TweetText({ text }: { readonly text: string }) {
  const parts = text.split(TOKEN)
  return (
    <p className="mt-3 line-clamp-4 whitespace-pre-wrap text-sm leading-5 text-zinc-100">
      {parts.map((part, index) => {
        if (part.startsWith("@")) {
          return (
            <a
              key={`${part}-${index}`}
              href={`https://x.com/${part.slice(1)}`}
              target="_blank"
              rel="noreferrer"
              className="text-[#1d9bf0] hover:underline"
            >
              {part}
            </a>
          )
        }
        if (part.startsWith("http://") || part.startsWith("https://")) {
          return (
            <a
              key={`${part}-${index}`}
              href={part}
              target="_blank"
              rel="noreferrer"
              className="break-all text-[#1d9bf0] hover:underline"
            >
              {part.replace(/^https?:\/\//, "")}
            </a>
          )
        }
        return <span key={`${part}-${index}`}>{part}</span>
      })}
    </p>
  )
}

function TweetCard({ tweet }: { readonly tweet: TweetTestimonial }) {
  const profileUrl = `https://x.com/${tweet.handle}`

  return (
    <article className="flex h-full max-h-52 w-full flex-col border border-white/8 bg-black p-4 transition-colors duration-200 hover:bg-surface">
      <div className="flex items-start gap-2.5">
        <a href={profileUrl} target="_blank" rel="noreferrer" className="shrink-0">
          <img
            src={tweet.avatar}
            alt=""
            width={40}
            height={40}
            loading="lazy"
            decoding="async"
            className="size-10 rounded-full object-cover"
          />
        </a>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1">
            <a
              href={profileUrl}
              target="_blank"
              rel="noreferrer"
              className="truncate text-sm font-semibold text-white hover:underline"
            >
              {tweet.name}
            </a>
            {tweet.verified ? <VerifiedBadge /> : null}
          </div>
          <p className="truncate text-[13px] text-zinc-500">
            @{tweet.handle} · {tweet.date}
          </p>
        </div>
        <a
          href={tweet.url}
          target="_blank"
          rel="noreferrer"
          aria-label={`View ${tweet.name}'s post on X`}
          className="mt-0.5 text-zinc-500 transition-colors hover:text-white"
        >
          <XLogo className="size-3.5" />
        </a>
      </div>
      <TweetText text={tweet.text} />
    </article>
  )
}

function CommunityCard({ item }: { readonly item: CommunityTestimonial }) {
  return (
    <article className="flex h-full max-h-52 w-full flex-col border border-white/8 bg-black p-4 transition-colors duration-200 hover:bg-surface">
      <div className="min-w-0">
        <a
          href={item.url}
          target="_blank"
          rel="noreferrer"
          className="text-sm font-semibold text-white hover:underline"
        >
          {item.name}
        </a>
        <p className="text-[13px] text-zinc-500">
          {item.handle} · {item.date}
        </p>
      </div>
      <p className="mt-3 line-clamp-4 text-sm leading-5 text-zinc-100">{item.text}</p>
    </article>
  )
}

export function Testimonials() {
  return (
    <section id="testimonials" className="w-full scroll-mt-24 px-[clamp(1.5rem,4vw,4rem)]">
      <div className="home-heading">
        <h2>What developers are saying.</h2>
        <p className="max-w-lg text-sm leading-relaxed text-zinc-400 sm:text-base">
          Public posts from people using Hyper.
        </p>
      </div>
      <div className="grid w-full auto-rows-fr grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5">
        {TESTIMONIALS.map((item) =>
          item.kind === "tweet" ? (
            <TweetCard key={item.id} tweet={item} />
          ) : (
            <CommunityCard key={item.id} item={item} />
          ),
        )}
      </div>
    </section>
  )
}
