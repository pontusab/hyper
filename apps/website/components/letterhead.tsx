import Link from "next/link"

function GitHubIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="h-4 w-4">
      <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.53 1.032 1.53 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2Z" />
    </svg>
  )
}

function TwitterIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className="h-3.5 w-3.5">
      <path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z" />
    </svg>
  )
}

export function Letterhead({ bordered = false }: { readonly bordered?: boolean } = {}) {
  return (
    <header
      className={
        bordered
          ? "fixed inset-x-0 top-0 z-50 border-b border-white/6 bg-black/92 backdrop-blur-md"
          : "fixed inset-x-0 top-0 z-50"
      }
    >
      {bordered ? null : (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 -z-10 h-20 mask-b-from-50% bg-black/85 backdrop-blur-md"
        />
      )}
      <div className="flex h-16 w-full items-center justify-between px-6 sm:px-8">
        <Link
          href="/"
          className="font-mono text-sm font-semibold tracking-[0.22em] text-white transition-opacity hover:opacity-75"
        >
          HYPER
        </Link>

        <nav className="flex items-center gap-4 text-zinc-400">
          <Link href="/docs" className="py-2 text-sm transition-colors hover:text-white">
            Docs
          </Link>
          <Link href="/docs/packages" className="py-2 text-sm transition-colors hover:text-white">
            Packages
          </Link>
          <a
            href="https://github.com/pontusab/hyper"
            target="_blank"
            rel="noreferrer"
            aria-label="GitHub"
            className="inline-flex items-center justify-center p-1 transition-colors hover:text-white"
          >
            <GitHubIcon />
          </a>
          <a
            href="https://x.com/pontusab"
            target="_blank"
            rel="noreferrer"
            aria-label="Twitter"
            className="inline-flex items-center justify-center p-1 transition-colors hover:text-white"
          >
            <TwitterIcon />
          </a>
        </nav>
      </div>
    </header>
  )
}
