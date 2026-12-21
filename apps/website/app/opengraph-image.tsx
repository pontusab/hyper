import { ImageResponse } from "next/og"

export const alt = "Hyper — The fastest TypeScript API framework for Bun"
export const size = { width: 1200, height: 630 }
export const contentType = "image/png"

export default function OpengraphImage() {
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          background: "#000000",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 24,
        }}
      >
        <div
          style={{
            fontSize: 220,
            fontWeight: 900,
            fontStyle: "italic",
            letterSpacing: -10,
            color: "#ffffff",
            lineHeight: 0.9,
          }}
        >
          HYPER
        </div>
        <div
          style={{
            fontSize: 26,
            color: "#a1a1aa",
            letterSpacing: 1,
          }}
        >
          504,360 reqs/s · Bun 1.5 AOT · Distributed as source
        </div>
      </div>
    ),
    { ...size },
  )
}
