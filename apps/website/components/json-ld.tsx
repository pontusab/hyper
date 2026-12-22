export function JsonLd({ data }: { readonly data: object }) {
  return (
    <script
      type="application/ld+json"
      // Escaping `<` keeps a string value from closing the script tag.
      dangerouslySetInnerHTML={{ __html: JSON.stringify(data).replace(/</g, "\\u003c") }}
    />
  )
}
