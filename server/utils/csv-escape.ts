export function csvEscape(v: string): string {
  let value = v
  if (value.length > 0 && /^[=+\-@\t\r]/.test(value)) {
    value = `'${value}`
  }
  if (/[,;"\n\r\t]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

// why(security): the whole # line is escaped as one cell; escaping only the label leaves a comma that starts a formula cell
export function csvMetaLine(line: string): string {
  return csvEscape(line)
}
