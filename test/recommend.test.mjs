import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import {
  buildBookCard,
  buildUserTaste,
  cosineSimilarity,
  findNextInSeries,
  parseRecommendationJson,
  recommendBooks,
  setLibraryIndexPath,
  syncLibraryIndex,
} from "../src/ai/recommend.mjs"

function sampleLibraryItems() {
  return [
    {
      id: "b1",
      libraryId: "lib1",
      mediaType: "book",
      updatedAt: 100,
      media: {
        duration: 18 * 3600,
        tags: ["desert", "classic"],
        metadata: {
          title: "Dune",
          authorName: "Frank Herbert",
          series: [{ name: "Dune", sequence: "1" }],
          genres: ["Sci-Fi", "Adventure"],
          description: "<p>Desert planet Arrakis and House Atreides.</p>",
          language: "en",
        },
      },
    },
    {
      id: "b2",
      libraryId: "lib1",
      mediaType: "book",
      updatedAt: 100,
      media: {
        duration: 9 * 3600,
        tags: ["desert"],
        metadata: {
          title: "Dune Messiah",
          authorName: "Frank Herbert",
          series: [{ name: "Dune", sequence: "2" }],
          genres: ["Sci-Fi"],
          description: "Paul Atreides rules as emperor.",
          language: "en",
        },
      },
    },
    {
      id: "b3",
      libraryId: "lib1",
      mediaType: "book",
      updatedAt: 100,
      media: {
        duration: 6 * 3600,
        tags: ["sea", "pirates"],
        metadata: {
          title: "Treasure Island",
          authorName: "Robert Louis Stevenson",
          series: [],
          genres: ["Adventure"],
          description: "A young boy sails in search of buried pirate treasure.",
          language: "en",
        },
      },
    },
    {
      id: "b4",
      libraryId: "lib1",
      mediaType: "book",
      updatedAt: 100,
      media: {
        duration: 4 * 3600,
        tags: ["time-travel"],
        metadata: {
          title: "The Time Machine",
          authorName: "H. G. Wells",
          series: [],
          genres: ["Sci-Fi"],
          description: "A scientist travels to the far future.",
          language: "en",
        },
      },
    },
    {
      id: "b5",
      libraryId: "lib1",
      mediaType: "book",
      updatedAt: 100,
      media: {
        duration: 24 * 3600,
        tags: ["grimdark"],
        metadata: {
          title: "Bleak Tome",
          authorName: "Grim Author",
          series: [],
          genres: ["Dark Fantasy"],
          description: "A very long and bleak war chronicle.",
          language: "en",
        },
      },
    },
  ]
}

describe("Phase 4: What next? recommendations", () => {
  const dir = mkdtempSync(join(tmpdir(), "lectern-rec-"))
  const indexPath = join(dir, "library-index.json")
  const user = { id: "u1", username: "gert", type: "admin" }

  beforeEach(() => {
    rmSync(indexPath, { force: true })
    setLibraryIndexPath(indexPath)
  })

  after(() => {
    rmSync(dir, { recursive: true, force: true })
  })

  it("indexes library book cards, computes embeddings, and persists to disk", async () => {
    const raw = sampleLibraryItems()
    let embedCalls = 0
    const cards = await syncLibraryIndex(
      { token: "tok" },
      {
        getLibraries: async () => [{ id: "lib1", name: "Books", mediaType: "book" }],
        getLibraryItems: async () => raw,
        embed: async (texts) => {
          embedCalls++
          return { embeddings: texts.map((_, i) => [1, i * 0.1]), usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 } }
        },
        recordUsage: async () => {},
        settings: { provider: "openai", embeddingModel: "text-embedding-3-small" },
      },
    )

    assert.equal(cards.length, 5)
    assert.equal(embedCalls, 1)
    assert.ok(existsSync(indexPath))
    assert.equal(cards.find((c) => c.itemId === "b1").description, "Desert planet Arrakis and House Atreides.")
    assert.ok(cosineSimilarity([1, 0], [1, 0]) > 0.99)
  })

  it("finds Next in a series deterministically with zero AI calls", async () => {
    const cards = sampleLibraryItems().map(buildBookCard)
    const progress = [{ libraryItemId: "b1", isFinished: true, progress: 1, finishedAt: Date.now() - 86_400_000 }]
    const taste = buildUserTaste(progress, new Map(cards.map((c) => [c.itemId, c])))
    const nexts = findNextInSeries(cards, taste)
    assert.equal(nexts.length, 1)
    assert.equal(nexts[0].itemId, "b2")
    assert.match(nexts[0].reason, /Next in Dune \(#2\)/)

    // Calling recommendBooks with chips: ["series"] and no prompt makes 0 LLM calls
    const res = await recommendBooks(
      { chips: ["series"], token: "tok", user },
      {
        cards,
        getUserProfile: async () => ({ mediaProgress: progress }),
        complete: async () => { throw new Error("LLM should not be called for pure series-next!") },
        requireAiAccess: () => { throw new Error("AI access check should not block no-AI series-next!") },
      },
    )
    assert.equal(res.usedAi, false)
    assert.equal(res.items.length, 1)
    assert.equal(res.items[0].itemId, "b2")
  })

  it("filters unread/short in code, rejects hallucinated itemIds, and passes taste signals to LLM", async () => {
    const cards = sampleLibraryItems().map(buildBookCard)
    const progress = [
      { libraryItemId: "b1", isFinished: true, progress: 1, finishedAt: Date.now() - 86_400_000 },
      { libraryItemId: "b5", isFinished: false, progress: 0.2, lastUpdate: Date.now() - 90 * 86_400_000 }, // abandoned
    ]
    let promptSeen = ""

    const res = await recommendBooks(
      { prompt: "short and adventurous", chips: ["unread", "short"], limit: 5, language: "nl", token: "tok", user },
      {
        cards,
        getUserProfile: async () => ({ mediaProgress: progress }),
        requireAiAccess: () => {},
        checkBudget: () => ({ allowed: true }),
        recordUsage: async () => {},
        settings: { provider: "openai", model: "gpt-4o-mini", embeddingModel: "" },
        complete: async (req) => {
          promptSeen = req.messages[0].content
          // Include a hallucinated ID ("fake-999") and a filtered-out ID ("b5") to verify strict ID filtering
          return {
            text: JSON.stringify({
              recommendations: [
                { itemId: "fake-999", reason: "Hallucinated book" },
                { itemId: "b5", reason: "Too long, filtered out" },
                { itemId: "b3", reason: "Vlot piratenavontuur." },
                { itemId: "b4", reason: "Kort en fantasierijk." },
              ],
            }),
            model: "gpt-4o-mini",
            usage: { inputTokens: 300, outputTokens: 80, totalTokens: 380 },
          }
        },
      },
    )

    assert.equal(res.usedAi, true)
    assert.equal(res.totalCandidates, 2) // only b3 (6h) and b4 (4h) are unread AND <= 8h
    assert.equal(res.items.length, 2)
    assert.deepEqual(
      res.items.map((x) => x.itemId),
      ["b3", "b4"],
    )
    assert.ok(promptSeen.includes("Abandoned/put down: Bleak Tome"))
    assert.ok(!promptSeen.includes("[b2]")) // 9h > 8h filtered out
  })

  it("parses fenced and array-shaped recommendation JSON strictly against validIds", () => {
    const valid = new Set(["a", "b"])
    const picks = parseRecommendationJson('```json\n[{"itemId":"a","reason":"Great"},{"itemId":"c","reason":"Fake"},{"itemId":"a","reason":"Dup"}]\n```', valid)
    assert.deepEqual(picks, [{ itemId: "a", reason: "Great" }])
  })

  it("isolates library visibility per user while sharing cached embeddings, and errors on all-hallucinated output", async () => {
    const all = sampleLibraryItems()
    const kidAllowed = all.filter((i) => i.id === "b3" || i.id === "b4")
    let embedCalls = 0
    const deps = {
      getLibraries: async () => [{ id: "lib1", name: "Books", mediaType: "book" }],
      getLibraryItems: async (_libId, tok) => (tok === "kid-tok" ? kidAllowed : all),
      embed: async (texts) => {
        embedCalls++
        return { embeddings: texts.map(() => [0.5, 0.5]), usage: { inputTokens: 20, outputTokens: 0, totalTokens: 20 } }
      },
      recordUsage: async () => {},
      settings: { provider: "openai", embeddingModel: "text-embedding-3-small" },
    }

    // Admin indexes all 5 items (1 embed call)
    const adminCards = await syncLibraryIndex({ token: "admin-tok", user: { id: "u-admin", type: "admin" } }, deps)
    assert.equal(adminCards.length, 5)
    assert.equal(embedCalls, 1)

    // Restricted kid sees ONLY b3 & b4, reuses cached embeddings (0 new embed calls), and does NOT delete admin's items
    const kidCards = await syncLibraryIndex({ token: "kid-tok", user: { id: "u-kid", type: "user" } }, deps)
    assert.deepEqual(kidCards.map((c) => c.itemId).sort(), ["b3", "b4"])
    assert.equal(embedCalls, 1)

    // Admin still sees all 5 items
    const adminCardsAgain = await syncLibraryIndex({ token: "admin-tok", user: { id: "u-admin", type: "admin" } }, deps)
    assert.equal(adminCardsAgain.length, 5)

    // All-hallucinated LLM response throws 502 instead of silently returning empty
    await assert.rejects(
      () =>
        recommendBooks(
          { prompt: "space", chips: ["unread"], token: "admin-tok", user: { id: "u-admin", type: "admin" } },
          {
            cards: adminCards,
            getUserProfile: async () => ({ mediaProgress: [] }),
            requireAiAccess: () => {},
            checkBudget: () => ({ allowed: true }),
            recordUsage: async () => {},
            settings: { provider: "openai", model: "gpt-4o-mini", embeddingModel: "" },
            complete: async () => ({ text: '{"recommendations":[{"itemId":"nonexistent","reason":"Nope"}]}', model: "m", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }),
          },
        ),
      (err) => err.status === 502,
    )
  })
})
