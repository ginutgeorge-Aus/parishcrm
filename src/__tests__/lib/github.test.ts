/** @jest-environment node */

import { createIssue, getIssue, resetPrivateRepoCache } from "@/lib/github"

const realFetch = global.fetch

const repoInfo = (priv: boolean | undefined) => ({ ok: true, status: 200, json: async () => ({ private: priv }) })

describe("createIssue", () => {
  beforeEach(() => {
    process.env.GITHUB_TOKEN = "test-token"
    process.env.GITHUB_REPO = "owner/repo"
    global.fetch = jest.fn()
    resetPrivateRepoCache()
  })

  afterEach(() => {
    global.fetch = realFetch
    delete process.env.GITHUB_TOKEN
    delete process.env.GITHUB_REPO
  })

  it("posts to the repo issues endpoint and returns the issue number", async () => {
    ;(global.fetch as jest.Mock)
      .mockResolvedValueOnce(repoInfo(true))
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ number: 42 }) })

    const result = await createIssue({ title: "T", body: "B", labels: ["bug"] })

    expect(result).toEqual({ number: 42 })
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe("https://api.github.com/repos/owner/repo")
    const [url, init] = (global.fetch as jest.Mock).mock.calls[1]
    expect(url).toBe("https://api.github.com/repos/owner/repo/issues")
    expect(init.method).toBe("POST")
    expect(init.headers.Authorization).toBe("Bearer test-token")
    expect(init.headers.Accept).toBe("application/vnd.github+json")
    expect(JSON.parse(init.body)).toEqual({ title: "T", body: "B", labels: ["bug"] })
  })

  it("throws on a non-2xx response", async () => {
    ;(global.fetch as jest.Mock)
      .mockResolvedValueOnce(repoInfo(true))
      .mockResolvedValueOnce({ ok: false, status: 401, text: async () => "Bad credentials" })
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("GitHub issue creation failed: 401")
  })

  it("refuses a public repo and never posts the issue", async () => {
    ;(global.fetch as jest.Mock).mockResolvedValue(repoInfo(false))
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("not a private repository")
    expect(global.fetch).toHaveBeenCalledTimes(1)
    expect((global.fetch as jest.Mock).mock.calls[0][1].method ?? "GET").toBe("GET")
  })

  it("fails closed when the visibility check returns an API error", async () => {
    ;(global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 404, json: async () => ({}) })
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("visibility check failed: 404")
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it("fails closed when the visibility check throws (network/timeout)", async () => {
    ;(global.fetch as jest.Mock).mockRejectedValue(new Error("boom"))
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("boom")
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it("fails closed when the response lacks a private flag", async () => {
    ;(global.fetch as jest.Mock).mockResolvedValue(repoInfo(undefined))
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("not a private repository")
  })

  it("caches a private result: second createIssue skips the repo check", async () => {
    ;(global.fetch as jest.Mock)
      .mockResolvedValueOnce(repoInfo(true))
      .mockResolvedValue({ ok: true, status: 201, json: async () => ({ number: 1 }) })
    await createIssue({ title: "T", body: "B" })
    await createIssue({ title: "T2", body: "B2" })
    const urls = (global.fetch as jest.Mock).mock.calls.map((c) => c[0])
    expect(urls.filter((u) => u === "https://api.github.com/repos/owner/repo")).toHaveLength(1)
    expect(urls.filter((u) => u.endsWith("/issues"))).toHaveLength(2)
  })

  it("does not cache a public result: a later check can pass once the repo is private", async () => {
    ;(global.fetch as jest.Mock)
      .mockResolvedValueOnce(repoInfo(false))
      .mockResolvedValueOnce(repoInfo(true))
      .mockResolvedValueOnce({ ok: true, status: 201, json: async () => ({ number: 3 }) })
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow()
    await expect(createIssue({ title: "T", body: "B" })).resolves.toEqual({ number: 3 })
  })

  it("throws when GITHUB_TOKEN is missing", async () => {
    delete process.env.GITHUB_TOKEN
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("GITHUB_TOKEN")
  })

  it("throws when GITHUB_REPO is missing", async () => {
    delete process.env.GITHUB_REPO
    await expect(createIssue({ title: "T", body: "B" })).rejects.toThrow("GITHUB_REPO")
  })
})

describe("getIssue", () => {
  beforeEach(() => {
    process.env.GITHUB_TOKEN = "test-token"
    process.env.GITHUB_REPO = "owner/repo"
    global.fetch = jest.fn()
  })

  afterEach(() => {
    global.fetch = realFetch
    delete process.env.GITHUB_TOKEN
    delete process.env.GITHUB_REPO
  })

  it("gets the issue and returns its state and state_reason", async () => {
    ;(global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ number: 5, state: "closed", state_reason: "not_planned" }),
    })

    const result = await getIssue(5)

    expect(result).toEqual({ state: "closed", stateReason: "not_planned" })
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0]
    expect(url).toBe("https://api.github.com/repos/owner/repo/issues/5")
    expect(init.method ?? "GET").toBe("GET")
    expect(init.headers.Authorization).toBe("Bearer test-token")
  })

  it("throws on a non-2xx response", async () => {
    ;(global.fetch as jest.Mock).mockResolvedValue({ ok: false, status: 404, text: async () => "Not Found" })
    await expect(getIssue(9)).rejects.toThrow("GitHub issue fetch failed: 404")
  })
})
