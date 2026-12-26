// Stands in for consola in the bundled citty; see tsdown.config.ts. citty styles only headings with
// it, and showHelp removes citty's styles and sets its own.
const plain = (text: string): string => text

export const colors = { bold: plain, gray: plain, underline: plain }

// citty names the default export in its own runMain and showUsage, which the relay does not call.
export default {}
