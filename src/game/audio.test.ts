import { afterEach, describe, expect, it, vi } from "vitest";
import { WordAudio } from "./audio";

describe("WordAudio sources", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not take a host's HTML fallback page for a word recording", async () => {
    // Hosts with a single-page fallback answer a missing voice file (and the
    // missing /api/tts) with index.html and a 200.
    const fetchMock = vi.fn(
      async () =>
        new Response("<!doctype html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await new WordAudio().testVoice("zyzzyva");

    expect(fetchMock).toHaveBeenCalled();
    expect(result).toEqual({ ok: false, kind: "no-voice-configured" });
  });

  it("still accepts a real recording", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          }),
      ),
    );
    const audio = new WordAudio();
    const states: string[] = [];
    audio.onStateChange((s) => states.push(s));
    audio.preload("the");
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Preloading is silent: no error state, and the word is ready to play.
    expect(states).toEqual([]);
    expect(audio.getState()).toBe("idle");
  });
});
