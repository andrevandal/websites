// Titles mark their highlighted words with asterisks: "Faça do design sua
// *vantagem competitiva.*". An unpaired asterisk is dropped.
type Part = { text: string; highlight: boolean }

const splitHighlight = (text: string): Part[] => {
  const chunks = text.split("*")
  // An even chunk count means an odd number of asterisks: one is unclosed.
  if (chunks.length % 2 === 0)
    return [{ text: chunks.join(""), highlight: false }]
  return chunks.flatMap((chunk, i) =>
    chunk ? [{ text: chunk, highlight: i % 2 === 1 }] : []
  )
}

export { splitHighlight }
