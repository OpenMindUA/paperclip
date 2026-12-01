import { REDACTED_EVENT_VALUE } from "../redaction.js";

// GitHub credentials by shape: classic/OAuth/app tokens (`ghp_`, `gho_`, ...)
// and fine-grained personal access tokens (`github_pat_`). There is no leading
// word boundary on purpose: a token glued to a word character (`build_ghp_...`)
// is masked, whole or split across chunks. Keep in step with
// COMMAND_GITHUB_TOKEN_SOURCE in packages/adapter-utils/src/command-redaction.ts.
const GITHUB_TOKEN_RE = /(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/g;
const GITHUB_TOKEN_START_RE = /^(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{16,}/;
const TOKEN_PREFIXES = ["github_pat_", "ghp_", "gho_", "ghu_", "ghs_", "ghr_"] as const;
const LEADING_WORD_RE = /^[A-Za-z0-9_]*/;

const MAX_PREFIX_LENGTH = Math.max(...TOKEN_PREFIXES.map((prefix) => prefix.length));

function isWordChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** Index where the trailing run of word characters of `text` begins. Linear, no regex backtracking. */
function trailingWordStart(text: string): number {
  let i = text.length;
  while (i > 0 && isWordChar(text.charCodeAt(i - 1))) i--;
  return i;
}

/** Offset in `text` (from `from`) where a token could begin or already begins, or -1. Linear in the word length. */
function tokenStart(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    for (const prefix of TOKEN_PREFIXES) {
      if (text.startsWith(prefix, i)) return i;
    }
    if (text.length - i < MAX_PREFIX_LENGTH) {
      const rest = text.slice(i);
      if (TOKEN_PREFIXES.some((prefix) => prefix.startsWith(rest))) return i;
    }
  }
  return -1;
}

/**
 * Pattern-based masking for streamed run-log output. A token can arrive split
 * across chunks, so a trailing part of the last word that could still become a token is held
 * back until the next chunk. Once a held tail is already a full token it is
 * masked at once and the rest of that word is dropped as it arrives, so a
 * token is never held without bound. Each stream keeps its own state.
 */
export function createRunLogTokenRedactor() {
  const pending = new Map<string, string>();
  const swallowing = new Set<string>();
  return {
    chunk(stream: string, chunk: string): string {
      let text = chunk;
      if (swallowing.has(stream)) {
        const rest = text.slice(LEADING_WORD_RE.exec(text)![0].length);
        if (rest === "") return "";
        swallowing.delete(stream);
        text = rest;
      }
      text = (pending.get(stream) ?? "") + text;
      pending.delete(stream);
      const start = tokenStart(text, trailingWordStart(text));
      if (start >= 0) {
        const tail = text.slice(start);
        if (GITHUB_TOKEN_START_RE.test(tail)) {
          swallowing.add(stream);
          return text.slice(0, start).replace(GITHUB_TOKEN_RE, REDACTED_EVENT_VALUE) + REDACTED_EVENT_VALUE;
        }
        pending.set(stream, tail);
        text = text.slice(0, start);
      }
      return text.replace(GITHUB_TOKEN_RE, REDACTED_EVENT_VALUE);
    },
    /** Release the held tail at the end of the stream. */
    finish(stream: string): string {
      swallowing.delete(stream);
      const held = pending.get(stream) ?? "";
      pending.delete(stream);
      // A held word that goes past a bare prefix is a partial token.
      return TOKEN_PREFIXES.some((prefix) => held.length > prefix.length && held.startsWith(prefix))
        ? REDACTED_EVENT_VALUE
        : held;
    },
  };
}
