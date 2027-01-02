require("node:fs").appendFileSync(require("node:path").join(process.env.TEMP, "icon", "ran"), process.argv.slice(2).join(" ") + "\n")
