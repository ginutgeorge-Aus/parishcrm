import { isHttpUrl } from "@/lib/httpUrl"

describe("isHttpUrl (AUD-5-43)", () => {
  it.each(["http://a.example", "https://a.example/path?x=1"])("accepts %s", (u) => expect(isHttpUrl(u)).toBe(true))
  it.each(["javascript:alert(1)", "data:text/html,x", "mailto:a@b.test", "ftp://a.example", "a.example", ""])(
    "rejects %s",
    (u) => expect(isHttpUrl(u)).toBe(false),
  )
})
