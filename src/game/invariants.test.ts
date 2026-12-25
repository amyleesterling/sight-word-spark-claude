// Property-style checks of the learning and collection rules, run over many
// random sessions rather than one hand-picked case.

import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOpenAiSpeechRequest, spokenFormOf } from "../../shared/tts";
import { CHOICES_PER_ROUND, TRAIL_LENGTH, WORD_LEVELS, type WordEntry } from "../../shared/words";
import { collectionProgress, pickNextCreature } from "./collection";
import { CREATURES, creaturesInSet } from "./creatures";
import {
  CURRENT_VERSION,
  freshSave,
  loadSave,
  migrateSave,
  persistSave,
  sanitizeCustomWords,
  type CollectedCreature,
} from "./storage";
import { buildTrail, requeueMissedWord, type TrailRound } from "./trail";

const LEVEL_ONE = WORD_LEVELS[0].words;

/** Mirror of App.tsx: short custom lists borrow Level 1 words as distractors. */
function distractorsFor(pool: WordEntry[]): WordEntry[] {
  return pool.length >= CHOICES_PER_ROUND ? pool : [...pool, ...LEVEL_ONE];
}

/**
 * Play a trail the way PlayScreen does: a first miss in a round re-queues the
 * word, the round then ends on the right answer, and the trail ends after
 * the last round. `misses(round, index)` says whether the child misses.
 */
function playTrail(
  pool: WordEntry[],
  misses: (round: TrailRound, index: number) => boolean,
): { rounds: TrailRound[]; missedAt: number[] } {
  const distractors = distractorsFor(pool);
  let rounds = buildTrail(pool, {}, Math.random, distractors);
  const missedAt: number[] = [];
  let index = 0;
  while (index < rounds.length) {
    expect(index, "trail must end").toBeLessThan(100);
    if (misses(rounds[index], index)) {
      missedAt.push(index);
      rounds = requeueMissedWord(rounds, index, distractors);
    }
    index += 1;
  }
  return { rounds, missedAt };
}

describe("missed words", () => {
  it("always come back later in the same trail, exactly once, wherever the miss happens", () => {
    for (let missIndex = 0; missIndex < TRAIL_LENGTH; missIndex++) {
      const { rounds } = playTrail(LEVEL_ONE, (round, i) => i === missIndex && !round.isRetry);
      const missed = rounds[missIndex].word.word;
      const later = rounds.slice(missIndex + 1).filter((r) => r.word.word === missed);
      expect(later, `miss at round ${missIndex}`).toHaveLength(1);
      expect(later[0].isRetry).toBe(true);
      expect(rounds).toHaveLength(TRAIL_LENGTH + 1);
    }
  });

  it("a child who misses every round still finishes: each word returns once, then the trail ends", () => {
    for (let run = 0; run < 25; run++) {
      const { rounds } = playTrail(LEVEL_ONE, () => true);
      expect(rounds).toHaveLength(TRAIL_LENGTH * 2);
      const firstTries = rounds.filter((r) => !r.isRetry).map((r) => r.word.word);
      const retries = rounds.filter((r) => r.isRetry).map((r) => r.word.word);
      expect(retries.slice().sort()).toEqual(firstTries.slice().sort());
    }
  });
});

describe("tiny and messy custom lists", () => {
  it("cleans duplicates, blanks, mixed case and punctuation before they reach a trail", () => {
    const messy = ["Cat", "cat", "CAT", "", "   ", " dog ", "dog!", "it's", "re-do", "a b", "é", "x".repeat(25)];
    expect(sanitizeCustomWords(messy)).toEqual(["Cat", "dog", "it's", "re-do"]);
    expect(sanitizeCustomWords("cat")).toEqual([]);
    expect(sanitizeCustomWords(undefined)).toEqual([]);
  });

  it("a list of 1 or 2 words gives a trail of that many words, full unique choices, and an end", () => {
    for (const words of [["cat"], ["cat", "the"], ["The", "they", "that"]]) {
      const pool = sanitizeCustomWords(words).map((word) => ({ word }));
      for (let run = 0; run < 25; run++) {
        const { rounds } = playTrail(pool, () => true);
        expect(rounds.length).toBeGreaterThanOrEqual(pool.length);
        expect(rounds.length).toBeLessThanOrEqual(pool.length * 2);
        for (const round of rounds) {
          expect(round.choices).toHaveLength(CHOICES_PER_ROUND);
          expect(round.choices.filter((c) => c === round.word.word)).toHaveLength(1);
          expect(new Set(round.choices.map((c) => c.toLowerCase())).size).toBe(CHOICES_PER_ROUND);
        }
      }
    }
  });

  it("an empty list builds an empty trail rather than throwing", () => {
    expect(buildTrail([], {}, Math.random, distractorsFor([]))).toEqual([]);
  });
});

describe("collection", () => {
  it("never awards a creature twice before both sets are complete, and progress never overshoots or slips", () => {
    for (let run = 0; run < 50; run++) {
      const collection: CollectedCreature[] = [];
      let last = collectionProgress(collection);
      for (let hatch = 0; hatch < CREATURES.length; hatch++) {
        const next = pickNextCreature(collection);
        expect(collection.some((c) => c.id === next.id), `repeat of ${next.id}`).toBe(false);
        // Set 2 creatures only appear once every set 1 creature is found.
        expect(next.set).toBe(hatch < creaturesInSet(1).length ? 1 : 2);
        collection.push({ id: next.id, discoveredAt: hatch });

        const now = collectionProgress(collection);
        expect(now.found).toBeLessThanOrEqual(now.total);
        expect(now.found).toBeGreaterThanOrEqual(0);
        expect(now.set).toBeGreaterThanOrEqual(last.set);
        if (now.set === last.set) expect(now.found).toBe(last.found + 1);
        last = now;
      }
      expect(collection).toHaveLength(CREATURES.length);
      // Encore hatches after everything is found change nothing.
      expect(collectionProgress(collection)).toEqual({ set: 2, found: 7, total: 7 });
    }
  });

  it("ignores unknown ids and repeats in stored data when counting", () => {
    const collection = [
      { id: "twig", discoveredAt: 1 },
      { id: "twig", discoveredAt: 2 },
      { id: "retired-creature", discoveredAt: 3 },
    ];
    expect(collectionProgress(collection)).toEqual({ set: 1, found: 1, total: 7 });
  });
});

describe("saved data", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the collection when migrating a save with an older or missing version", () => {
    const collection = [
      { id: "twig", discoveredAt: 10 },
      { id: "bloom", discoveredAt: 20 },
    ];
    for (const version of [undefined, 0, 1, "2"]) {
      const migrated = migrateSave(JSON.stringify({ version, collection, unlockedLevel: 5 }), 4);
      expect(migrated.version).toBe(CURRENT_VERSION);
      expect(migrated.collection).toEqual(collection);
      expect(migrated.unlockedLevel).toBe(5);
    }
  });

  it("starts fresh, without throwing, when storage is missing, blocked or corrupt", () => {
    // No localStorage at all (this test runs in Node).
    expect(loadSave(4)).toEqual(freshSave(4));
    expect(() => persistSave(freshSave(4))).not.toThrow();

    // Private mode / quota exceeded: every call throws.
    const blocked = {
      getItem: () => {
        throw new DOMException("denied", "SecurityError");
      },
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    };
    vi.stubGlobal("localStorage", blocked);
    expect(loadSave(4)).toEqual(freshSave(4));
    expect(() => persistSave(freshSave(4))).not.toThrow();

    // Invalid or wrong-shaped JSON.
    for (const raw of ["{", "null", "[]", "42", '{"collection":"nope","practice":7,"customWords":{}}']) {
      vi.stubGlobal("localStorage", { getItem: () => raw, setItem: () => {} });
      expect(loadSave(4), raw).toEqual(freshSave(4));
    }
  });
});

describe("heteronym pronunciation metadata", () => {
  it("is what the speech request actually sends, whatever the case of the word", () => {
    expect(buildOpenAiSpeechRequest("read").input).toBe("reed");
    expect(buildOpenAiSpeechRequest("Read").input).toBe("reed");
    expect(buildOpenAiSpeechRequest("live").input).toBe("liv");
    expect(buildOpenAiSpeechRequest("cat").input).toBe("cat");
  });

  it("does not mistake inherited object properties for a respelling", () => {
    expect(spokenFormOf("constructor")).toBe("constructor");
    expect(spokenFormOf("toString")).toBe("toString");
  });
});
