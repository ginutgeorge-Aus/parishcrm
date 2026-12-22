/** @jest-environment node */
import { readUploadFile } from "@/lib/readUploadFile"

describe("readUploadFile", () => {
  it("returns the file from a multipart body", async () => {
    const fd = new FormData()
    fd.set("file", new File(["a,b"], "x.csv", { type: "text/csv" }))
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: fd }))
    expect("file" in res && res.file.name).toBe("x.csv")
  })

  it("rejects a body that is not valid multipart as a client error, not a throw", async () => {
    const res = await readUploadFile(
      new Request("http://localhost/x", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=zzz" }, body: "garbage" }),
    )
    expect(res).toEqual({ error: "Invalid request body", status: 400 })
  })

  it("rejects a text value in the file field", async () => {
    const fd = new FormData()
    fd.set("file", "not-a-file")
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: fd }))
    expect(res).toEqual({ error: "No file provided", status: 400 })
  })

  it("rejects a missing file field", async () => {
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: new FormData() }))
    expect(res).toEqual({ error: "No file provided", status: 400 })
  })

  it("returns the form data so callers can read the other fields", async () => {
    const fd = new FormData()
    fd.set("file", new File(["a"], "x.csv"))
    fd.set("source", "anz")
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: fd }))
    expect("formData" in res && res.formData.get("source")).toBe("anz")
  })

  it("reports an exact MiB limit in MB", async () => {
    const fd = new FormData()
    fd.set("file", new File([new Uint8Array(2 * 1024 * 1024 + 1)], "x.bin"))
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: fd }), { maxBytes: 2 * 1024 * 1024 })
    expect(res).toEqual({ error: "File too large (max 2MB)", status: 413 })
  })

  it("rejects a file over maxBytes with 413, reporting a non-MiB limit in bytes", async () => {
    const fd = new FormData()
    fd.set("file", new File(["abcdef"], "x.csv"))
    const res = await readUploadFile(new Request("http://localhost/x", { method: "POST", body: fd }), { maxBytes: 3 })
    expect(res).toEqual({ error: "File too large (max 3 bytes)", status: 413 })
  })
})
