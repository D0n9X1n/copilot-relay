// How many terminal columns text takes. It imports nothing, so the logger can use it.
export const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" })

// East Asian wide and fullwidth ranges, including the supplementary ideograph planes, and emoji
// shown as emoji: by default, or by an explicit presentation selector. A symbol such as ® or ✓ in
// its text presentation takes one column.
const wideCharacter = /^(?:[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]|[\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|\p{Extended_Pictographic}\ufe0f)/u

// A combining mark or zero-width character that a terminal draws on the column before it.
const zeroWidth = /^[\p{Mn}\p{Me}\u200b-\u200d\u2060\ufeff]+$/u

// Terminal columns of one user-perceived character: a combining mark joins the character before it,
// and one with nothing to join takes no column.
export const graphemeWidth = (grapheme: string): number => {
  if (zeroWidth.test(grapheme)) {
    return 0
  }

  return wideCharacter.test(grapheme) ? 2 : 1
}

export const displayWidth = (text: string): number => {
  let width = 0
  for (const { segment } of graphemes.segment(text)) {
    width += graphemeWidth(segment)
  }

  return width
}
