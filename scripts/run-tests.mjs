import { readdirSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"

const testsDir = fileURLToPath(new URL("../src/__tests__/", import.meta.url))
const files = readdirSync(testsDir)
	.filter((file) => file.endsWith(".test.ts"))
	.sort()

for (const file of files) {
	await import(new URL(`../src/__tests__/${file}`, import.meta.url).href)
}

if (files.length === 0) {
	console.error(`No test files found in ${join(testsDir)}`)
	process.exitCode = 1
}
