export * as LocalAgentScrub from "./scrub.js"

const secret: ReadonlyArray<RegExp> = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
]
// `NAME=value` and `"name": "value"` where the name says it is a secret.
const named = /((?:api[_-]?key|secret|token|password|passwd|authorization|credential)[\w-]*["']?\s*[:=]\s*["']?)([^\s"',;]{4,})/gi

/** Text with keys, tokens and the user's home folder replaced, before it leaves the machine for the expert. */
export function scrub(text: string, home?: string) {
  const masked = secret.reduce((out, pattern) => out.replace(pattern, "[secret]"), text).replace(named, "$1[secret]")
  if (!home) return masked
  const forms = [home, home.replaceAll("\\", "/"), home.replaceAll("/", "\\")].filter((form) => form.length > 2)
  return forms.reduce((out, form) => out.split(form).join("~"), masked)
}
