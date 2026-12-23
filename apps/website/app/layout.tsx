import { Analytics } from "@vercel/analytics/next"
import type { Metadata } from "next"
import { Geist, Inter, JetBrains_Mono } from "next/font/google"
import { HighlightFont } from "@/components/highlight-font"
import { GetStartedBanner } from "@/components/get-started-banner"
import { DESCRIPTION, HOME_TITLE, SITE_NAME, SITE_URL } from "@/lib/site"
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

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: {
    default: HOME_TITLE,
    template: `%s · ${SITE_NAME}`,
  },
  description: DESCRIPTION,
  openGraph: {
    title: HOME_TITLE,
    description: DESCRIPTION,
    type: "website",
    url: SITE_URL,
    siteName: SITE_NAME,
  },
  twitter: {
    card: "summary_large_image",
    title: HOME_TITLE,
    description: DESCRIPTION,
    creator: "@pontusab",
  },
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`dark ${sans.variable} ${mono.variable} ${display.variable}`}>
      <body className="min-h-screen bg-black text-white antialiased">
        {children}
        <GetStartedBanner />
        <HighlightFont />
        <Analytics />
      </body>
    </html>
  )
}
