export function normalizeWorkspace(value: string): string {
  if (typeof value !== "string" || value.length === 0 || !value.startsWith("/")) {
    throw new Error("INVALID_WORKSPACE: workspace must be an absolute path")
  }
  const parts: string[] = []
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue
    if (part === "..") {
      if (parts.length === 0) throw new Error("INVALID_WORKSPACE: workspace escapes root")
      parts.pop()
      continue
    }
    parts.push(part)
  }
  return parts.length === 0 ? "/" : `/${parts.join("/")}`
}

function containsPath(parent: string, child: string): boolean {
  if (parent === child) return true
  if (parent === "/") return child.startsWith("/")
  return child.startsWith(`${parent}/`)
}

export function workspacesOverlap(left: string, right: string): boolean {
  const a = normalizeWorkspace(left)
  const b = normalizeWorkspace(right)
  return containsPath(a, b) || containsPath(b, a)
}
