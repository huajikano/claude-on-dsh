#!/usr/bin/env node
/**
 * Install tools/panel.css as the panel's stylesheet inside client.js.
 *
 * The panel's whole stylesheet lives in one template literal (`const CSS = \`…\``),
 * which is also why CSS and JS have to be kept apart: a backtick or a `${` inside
 * that CSS silently ends the template. This script therefore (1) refuses to write
 * a stylesheet containing either, (2) parses it with postcss before touching the
 * file, and (3) swaps it in whole, so the CSS can be authored as a real .css file
 * with an editor that understands it.
 *
 *   node tools/apply-panel-css.mjs [--check]
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

/**
 * postcss is a dev convenience, not a dependency of this plugin (the shipped
 * bundle has none). When it is not installed the stylesheet is still checked for
 * the two characters that would break the template, and the parse step is simply
 * skipped — `node --check client.js` after the write is the real backstop.
 */
function loadPostcss() {
  const require = createRequire(import.meta.url)
  try { return require('postcss') } catch { return null }
}

const postcss = loadPostcss()

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))
const CSS_FILE = fileURLToPath(new URL('./panel.css', import.meta.url))
const check = process.argv.includes('--check')

const css = readFileSync(CSS_FILE, 'utf8')

for (const [bad, why] of [['`', 'a backtick would end the JS template'], ['${', 'a template expression would be evaluated by JS']]) {
  if (css.includes(bad)) throw new Error(`panel.css contains ${JSON.stringify(bad)}: ${why}`)
}

if (postcss) {
  try {
    const root = postcss.parse(css, { from: CSS_FILE })
    let rules = 0
    root.walkRules(() => { rules += 1 })
    console.log(`panel.css parses: ${rules} rules, ${css.length} chars`)
  } catch (error) {
    throw new Error(`panel.css does not parse: ${error.message}`)
  }
} else {
  console.log(`panel.css: ${css.length} chars (postcss not installed; parse step skipped)`)
}

const source = readFileSync(CLIENT, 'utf8')
const anchor = source.indexOf('const CSS = `')
if (anchor < 0) throw new Error('the `const CSS = ' + '`' + '` template is gone; client.js moved')
const start = source.indexOf('`', anchor) + 1
const end = source.indexOf('`', start)
if (end < 0) throw new Error('could not find the end of the stylesheet template')

const current = source.slice(start, end)
// client.js is checked in with CRLF on Windows while panel.css is authored the
// same way, so compare and rewrite with a single EOL style. Comparing raw text
// made the check fail on line endings alone after any editor touched the file.
const eol = current.includes('\r\n') ? '\r\n' : '\n'
const normalized = css.replace(/\r\n/g, '\n').replace(/\s+$/, '')
const next = eol + normalized.replace(/\n/g, eol) + eol
const same = current.replace(/\r\n/g, '\n') === next.replace(/\r\n/g, '\n')
console.log(`stylesheet: ${current.length} -> ${next.length} chars (${same ? 'identical' : 'changed'})`)
if (check) process.exit(same ? 0 : 1)
if (same) process.exit(0)

writeFileSync(CLIENT, source.slice(0, start) + next + source.slice(end), 'utf8')
console.log(`wrote ${CLIENT}`)
