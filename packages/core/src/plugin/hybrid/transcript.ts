export * as HybridTranscript from "./transcript.js"

import type { SessionMessage } from "@opencode/schema/session-message"

export interface Caps {
  readonly total: number
  readonly user: number
  readonly assistant: number
  readonly input: number
  readonly result: number
}

/** What the expert reads when it only advises on the next step. */
export const SHORT: Caps = { total: 14_000, user: 600, assistant: 800, input: 200, result: 400 }

/**
 * What the expert reads when it judges a finished turn and writes skills from it: every command and its output almost
 * in full, so that a skill is made from what really ran. The caps only keep a runaway output from filling the prompt.
 */
export const FULL: Caps = { total: 120_000, user: 4_000, assistant: 6_000, input: 4_000, result: 6_000 }

/**
 * The whole chat so far as one line per thing said or run, oldest first, for the expert to read: what the user wants,
 * what the smaller model answered, what it ran and what came back. When it is too long the oldest lines are dropped.
 */
export function render(messages: ReadonlyArray<SessionMessage.Info>, caps: Caps = SHORT) {
  const limit = caps.total
  const lines = messages.flatMap((message) => linesOf(message, caps))
  // The first line from which everything after it fits; the lines before it are the oldest and are dropped.
  const start = lines
    .map((_, index) => lines.slice(index).reduce((sum, line) => sum + line.length + 1, 0))
    .findIndex((size) => size <= limit)
  const kept = start === -1 ? [] : lines.slice(start)
  const dropped = lines.length - kept.length
  return [...(dropped > 0 ? [`[${dropped} earlier lines omitted]`] : []), ...kept].join("\n")
}

/**
 * Whether the model's reply to the last user message has no text and no tool call, so that the user got nothing. A
 * small model gets there by calling a tool that does not exist, which the provider drops without a word.
 */
export function emptyReply(messages: ReadonlyArray<SessionMessage.Info>) {
  const reply = messages
    .slice(messages.findLastIndex((message) => message.type === "user") + 1)
    .findLast((message) => message.type === "assistant")
  return (
    reply?.type === "assistant" &&
    reply.content.every((part) => part.type === "reasoning" || (part.type === "text" && part.text.trim() === ""))
  )
}

/**
 * Whether the last reply of the turn holds no text for the user. A model that runs tools and then stops, or that writes its
 * answer into a file, leaves the user with a screen of tool output and no answer.
 */
export function unanswered(messages: ReadonlyArray<SessionMessage.Info>) {
  const reply = messages
    .slice(messages.findLastIndex((message) => message.type === "user") + 1)
    .findLast((message) => message.type === "assistant")
  return reply?.type === "assistant" && !reply.content.some((part) => part.type === "text" && part.text.trim() !== "")
}

export interface FollowUp {
  /** The user asked much the same thing again, or said the answer was wrong. */
  readonly kind: "repeat" | "dispute"
  /** What the user asked before, and what the model answered. */
  readonly asked: string
  readonly answered: string
}

// Hinglish and English words with which a user says that an answer was wrong or asks for it again.
const DISPUTE =
  /\b(nahi|nhi|nahin|galat|ghalat|wrong|incorrect|not (?:right|correct|true)|jhooth|phir se|fir se|dobara|again|still|abhi bhi|are you sure|sure)\b/i

/**
 * Whether a new message from the user shows that they are not satisfied with the answer they got: it asks much the
 * same thing as one of their last three messages, or it says the answer is wrong. A small model does not infer that
 * by itself, so the plugin says it. `messages` may already hold the new message.
 */
export function followUp(messages: ReadonlyArray<SessionMessage.Info>, prompt: string): FollowUp | undefined {
  const lastUser = messages.findLastIndex((message) => message.type === "user")
  const newest = messages[lastUser]
  // The new message may be stored already: then nothing came after it, and it is not an earlier question.
  const stored =
    newest?.type === "user" &&
    newest.text.trim() === prompt.trim() &&
    !messages.slice(lastUser + 1).some((message) => message.type === "assistant")
  const earlier = (stored ? messages.slice(0, lastUser) : messages).filter((message) => message.type === "user")
  const asked = earlier.at(-1)
  if (asked?.type !== "user") return undefined
  const kind = earlier.slice(-3).some((message) => message.type === "user" && similar(message.text, prompt))
    ? "repeat"
    : DISPUTE.test(prompt)
      ? "dispute"
      : undefined
  if (!kind) return undefined
  const after = messages.slice(messages.indexOf(asked) + 1)
  const answered = after
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join(" ")
  return { kind, asked: head(asked.text, 200), answered: answered.trim() ? head(answered, 300) : "(it ran commands and gave no text)" }
}

// Share of the words they have in common, which stays high when a question is repeated with other words around it.
function similar(left: string, right: string) {
  const words = (text: string) => new Set(text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 2))
  const a = words(left)
  const b = words(right)
  const shared = [...a].filter((word) => b.has(word)).length
  const total = new Set([...a, ...b]).size
  return total > 0 && shared / total >= 0.6
}

function linesOf(message: SessionMessage.Info, caps: Caps): string[] {
  if (message.type === "user") return [`USER: ${head(message.text, caps.user)}`]
  if (message.type !== "assistant") return []
  return message.content.flatMap((part) => {
    if (part.type === "text") return part.text.trim() ? [`ASSISTANT: ${head(part.text, caps.assistant)}`] : []
    if (part.type !== "tool") return []
    const input = typeof part.state.input === "string" ? part.state.input : JSON.stringify(part.state.input)
    const command = typeof part.state.input === "object" && typeof part.state.input.command === "string" ? part.state.input.command : input
    return [`TOOL ${part.name}: ${head(command, caps.input)}`, `RESULT: ${resultOf(part.state, caps.result)}`]
  })
}

function resultOf(state: SessionMessage.ToolState, size: number) {
  if (state.status === "streaming" || state.status === "running") return "(not finished)"
  const text = (state.content ?? [])
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join(" ")
  if (state.status === "error") return `(error) ${tail(state.error.message, size)} ${tail(text, size)}`.trim()
  return text.trim() ? tail(text, size) : "(no output)"
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim()
const head = (text: string, size: number) => (flat(text).length > size ? `${flat(text).slice(0, size - 1)}…` : flat(text))
// A failure and its error sit at the end of an output, so the end is what is kept.
const tail = (text: string, size: number) => (flat(text).length > size ? `…${flat(text).slice(-(size - 1))}` : flat(text))
