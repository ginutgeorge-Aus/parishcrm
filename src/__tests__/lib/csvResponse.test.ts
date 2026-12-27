/** @jest-environment node */
import { csvResponse, csvStreamResponse } from "@/lib/csvResponse"

describe("csvResponse", () => {
  it("sets UTF-8 content type, no-store, attachment filename and a BOM", async () => {
    const res = csvResponse("a,b\n1,2", "report-2026-01-01.csv")
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="report-2026-01-01.csv"')
    expect(res.headers.get("x-export-truncated")).toBeNull()
    expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("\uFEFFa,b\n1,2")
  })

  it("does not double the BOM", async () => {
    expect(Buffer.from(await csvResponse("\uFEFFx", "a.csv").arrayBuffer()).toString("utf8")).toBe("\uFEFFx")
  })

  it("sanitises header-breaking characters in the filename and adds .csv", () => {
    const res = csvResponse("x", 'we"ird\r\nname')
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="we-ird-name.csv"')
  })

  it("sets x-export-truncated only when truncated", () => {
    expect(csvResponse("x", "a.csv", { truncated: true }).headers.get("x-export-truncated")).toBe("true")
    expect(csvResponse("x", "a.csv", { truncated: false }).headers.get("x-export-truncated")).toBeNull()
  })
})

describe("csvStreamResponse", () => {
  const streamOf = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        parts.forEach((p) => c.enqueue(new TextEncoder().encode(p)))
        c.close()
      },
    })

  it("prepends one BOM, joins chunks and sets the shared headers", async () => {
    const res = csvStreamResponse(streamOf("a,b", "\n1,2"), "r.csv", { truncated: true })
    expect(res.headers.get("content-type")).toBe("text/csv; charset=utf-8")
    expect(res.headers.get("cache-control")).toBe("no-store")
    expect(res.headers.get("content-disposition")).toBe('attachment; filename="r.csv"')
    expect(res.headers.get("x-export-truncated")).toBe("true")
    expect(Buffer.from(await res.arrayBuffer()).toString("utf8")).toBe("﻿a,b\n1,2")
  })

  it("cancels the source stream when the client cancels", async () => {
    const cancel = jest.fn()
    const src = new ReadableStream<Uint8Array>({ pull: () => undefined, cancel })
    const reader = csvStreamResponse(src, "r.csv").body!.getReader()
    await reader.read() // BOM
    await reader.cancel("gone")
    expect(cancel).toHaveBeenCalledWith("gone")
  })

  it("propagates a source error to the reader", async () => {
    const bad = new ReadableStream<Uint8Array>({ start: (c) => c.error(new Error("boom")) })
    await expect(csvStreamResponse(bad, "r.csv").text()).rejects.toThrow("boom")
  })
})
