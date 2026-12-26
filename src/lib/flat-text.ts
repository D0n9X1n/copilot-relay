/**
 * The same text as one block of memory.
 *
 * V8 keeps a text built with + or a template as a pair of pointers, and one cut with slice() or a
 * pattern as a pointer into its source. JSON.stringify starts over on a slower path, about twice the
 * time for the whole value, as soon as it meets either one. So text the relay builds for an upstream
 * body goes through here. It also lets go of the longer text a slice was cut from.
 */
export const flatText = (text: string): string =>
  // join() writes its result into new memory, but returns a lone part as it is.
  text.length < 2 ? text : [text.slice(0, 1), text.slice(1)].join("")
