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

const TITLE = "Hyper — The fastest TypeScript API framework for Bun"
const DESCRIPTION =
  "Built for Bun 1.5 AOT compilation and distributed as source. Zero framework runtime dependency, end-to-end type safety, OpenAPI 3.1, and native MCP."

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

export default function RootLayout({
  children,
}: {
  children: React.ReactNode
}) {
  return (
    <html lang="en" className={`dark ${sans.variable} ${mono.variable} ${display.variable}`}>
      <body className="min-h-screen bg-black text-white antialiased">{children}</body>
    </html>
  )
}
