import { describe, expect, it } from "vitest";
import { createAgentIdentityRedactor } from "../services/agent-identity-redaction.js";
import { createRunLogTokenRedactor } from "../services/run-log-token-redaction.js";
import { redactCommandText } from "@paperclipai/adapter-utils/command-redaction";

// Synthetic values built at runtime: not real credentials.
const FINE_GRAINED = `github_pat_${"A".repeat(22)}_${"b".repeat(59)}`;
const CLASSIC = `ghp_${"C".repeat(36)}`;
const MASK = "***REDACTED***";

function feed(redactor: ReturnType<typeof createRunLogTokenRedactor>, stream: string, chunks: string[]) {
  return chunks.map((c) => redactor.chunk(stream, c)).join("") + redactor.finish(stream);
}

describe("run-log token redaction", () => {
  it("masks a fine-grained PAT and a classic token in one chunk", () => {
    const r = createRunLogTokenRedactor();
    expect(feed(r, "stdout", [`a ${FINE_GRAINED} b ${CLASSIC}\n`])).toBe(`a ${MASK} b ${MASK}\n`);
  });

  it.each([1, 5, 11, 12, 20, 40, 80])("masks a token split after %i characters", (cut) => {
    const text = `export T=${FINE_GRAINED}\nnext line\n`;
    const at = text.indexOf("github_pat_") + cut;
    const r = createRunLogTokenRedactor();
    const out = feed(r, "stdout", [text.slice(0, at), text.slice(at)]);
    expect(out).toBe(`export T=${MASK}\nnext line\n`);
  });

  it("masks a token delivered one character at a time", () => {
    const r = createRunLogTokenRedactor();
    const out = feed(r, "stdout", [...`x ${FINE_GRAINED} y`]);
    expect(out).toBe(`x ${MASK} y`);
  });

  it("keeps stdout and stderr state apart when chunks interleave", () => {
    const r = createRunLogTokenRedactor();
    const cut = 20;
    const out = r.chunk("stdout", FINE_GRAINED.slice(0, cut)) + r.chunk("stderr", "plain ")
      + r.chunk("stdout", FINE_GRAINED.slice(cut)) + r.finish("stdout") + r.finish("stderr");
    expect(out).toBe(`plain ${MASK}`);
  });

  it("does not hold a long token without bound", () => {
    const r = createRunLogTokenRedactor();
    expect(r.chunk("stdout", FINE_GRAINED.slice(0, 40))).toBe(MASK);
    expect(r.chunk("stdout", FINE_GRAINED.slice(40))).toBe("");
    expect(r.chunk("stdout", " ok")).toBe(" ok");
  });

  it("masks an interrupted partial token at the end of the stream", () => {
    const r = createRunLogTokenRedactor();
    expect(feed(r, "stdout", [`t=${FINE_GRAINED.slice(0, 15)}`])).toBe(`t=${MASK}`);
  });

  it("releases an ordinary word that only looks like a prefix", () => {
    const r = createRunLogTokenRedactor();
    expect(feed(r, "stdout", ["git", "hub is fine, ghost g"])).toBe("github is fine, ghost g");
  });

  it("leaves short look-alikes alone", () => {
    const r = createRunLogTokenRedactor();
    expect(feed(r, "stdout", ["github_pat_short ghp_abc\n"])).toBe("github_pat_short ghp_abc\n");
  });

  it.each([
    ["build_", "\n"],
    ["xghp_", " tail"],
    ["a1", "!"],
    ["", ""],
  ])("masks the same whole and split at every offset when glued to %j", (glue, after) => {
    for (const token of [FINE_GRAINED, CLASSIC]) {
      const text = `v=${glue}${token}${after}|${glue}${token}${after}`;
      const whole = feed(createRunLogTokenRedactor(), "stdout", [text]);
      expect(whole).not.toContain(token.slice(8, 30));
      for (let cut = 1; cut < text.length; cut++) {
        expect(feed(createRunLogTokenRedactor(), "stdout", [text.slice(0, cut), text.slice(cut)])).toBe(whole);
      }
    }
  });

  it("masks a glued token in the agent identity redactor, whole and split", () => {
    const text = `build_${FINE_GRAINED}\n`;
    const a = createAgentIdentityRedactor();
    const b = createAgentIdentityRedactor();
    const whole = a.chunk("stdout", text) + a.finish("stdout");
    const split = b.chunk("stdout", text.slice(0, 20)) + b.chunk("stdout", text.slice(20)) + b.finish("stdout");
    expect(whole).toBe(`build_${MASK}\n`);
    expect(split).toBe(whole);
  });

  it("is applied by the agent identity redactor on chunk and finish", () => {
    const r = createAgentIdentityRedactor();
    const out = r.chunk("stdout", `v=${FINE_GRAINED.slice(0, 30)}`) + r.chunk("stdout", FINE_GRAINED.slice(30) + "\n") + r.finish("stdout");
    expect(out).toBe(`v=${MASK}\n`);
  });
});

describe("run-log token redaction cost", () => {
  it.each(["!", " ", "\n", ""])("handles a very long word followed by %j in linear time", (after) => {
    const text = `${"A".repeat(200_000)}${after}`;
    const started = performance.now();
    const r = createRunLogTokenRedactor();
    const out = feed(r, "stdout", [text.slice(0, 100_000), text.slice(100_000)]);
    expect(out).toBe(text);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("handles a long run of repeated prefixes without stalling", () => {
    const text = `${"github_pat_".repeat(20_000)}!`;
    const started = performance.now();
    expect(feed(createRunLogTokenRedactor(), "stdout", [text])).toBe(`${MASK}!`);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("command text redaction", () => {
  it("masks a token glued to a word character", () => {
    expect(redactCommandText(`build_${FINE_GRAINED}`)).toBe(`build_${MASK}`);
  });

  it("masks a fine-grained PAT that carries no secret-looking name", () => {
    expect(redactCommandText(`curl ${FINE_GRAINED}`)).toBe(`curl ${MASK}`);
  });
});
