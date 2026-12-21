import type { ReactNode } from "react"
import { AudienceProvider } from "@/components/audience-context"
import { DocsSidebar } from "@/components/docs-sidebar"
import { Letterhead } from "@/components/letterhead"
import { DOCS_NAV } from "@/lib/docs"

export default function DocsLayout({ children }: { readonly children: ReactNode }) {
  return (
    <AudienceProvider>
      <div className="min-h-screen bg-black text-white">
        <Letterhead bordered />
        <div className="pt-16">
          <DocsSidebar groups={DOCS_NAV} />
          <div className="lg:pl-64">{children}</div>
        </div>
      </div>
    </AudienceProvider>
  )
}
