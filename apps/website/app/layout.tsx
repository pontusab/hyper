import { Analytics } from "@vercel/analytics/next"
import type { Metadata } from "next"
import { Geist, Inter, JetBrains_Mono } from "next/font/google"
import "./globals.css"

const sans = Inter({
  subsets: ["latin"],
  variable: "--font-inter",
  display: "swap",
})

const mono = JetBrains_Mono({
  subsets: ["latin"],
  variable: "--font-jetbrains",
  display: "swap",
})

const display = Geist({
  subsets: ["latin"],
  variable: "--font-geist",
  display: "swap",
})

const TITLE = "Hyper — The fastest way to build APIs for humans and agents"
const DESCRIPTION =
  "A Bun-native TypeScript framework with source code you own. Define routes once. Generate typed clients, OpenAPI specs, and MCP tools."

export const metadata: Metadata = {
  metadataBase: new URL("https://hyperjs.ai"),
  title: {
    default: TITLE,
    template: "%s · Hyper",
  },
  description: DESCRIPTION,
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    type: "website",
    url: "https://hyperjs.ai",
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
  },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`dark ${sans.variable} ${mono.variable} ${display.variable}`}>
      <body className="min-h-screen bg-black text-white antialiased">
        {children}
        <Analytics />
      </body>
    </html>
  )
}
