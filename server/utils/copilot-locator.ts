export function copilotScriptLocator(script: string): string {
  if (!/^[a-z0-9-]+\.mjs$/.test(script)) throw new Error(`not a plugin script name: ${script}`)
  const root = '"$HOME"/.copilot/installed-plugins'
  const isOurs =
    'node -e "try{process.exit(JSON.parse(require(\\"fs\\").readFileSync(process.argv[1],\\"utf8\\")).name===\\"tokenscope\\"?0:1)}catch(e){process.exit(1)}" "${d}plugin.json"'
  return (
    `s=$(ls -d ${root}/*/tokenscope-copilot/scripts/${script} 2>/dev/null | grep -v "/installed-plugins/_direct/" | sort -V | tail -n1); ` +
    `[ -n "$s" ] || s=$(for d in ${root}/_direct/*/; do ` +
    `[ -f "\${d}scripts/${script}" ] && ${isOurs} 2>/dev/null && echo "\${d}scripts/${script}"; done | sort -V | tail -n1)`
  )
}
