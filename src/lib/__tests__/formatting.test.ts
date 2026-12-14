import { maskEmail, safeDobDate, sessionDateFromTitle, contactUsSentence, fmtAmountString, fmtDateShort, formatLongDate } from "@/lib/formatting"

describe("date helpers: one short style, one long style", () => {
  it("fmtDateShort reads a UTC-midnight date without shifting the day", () => {
    expect(fmtDateShort(new Date("2024-07-01T00:00:00.000Z"))).toBe("01/07/2024")
  })
  it("fmtDateShort can read an instant in the church timezone", () => {
    // 23:30 UTC on 30 June is already 1 July in Sydney.
    expect(fmtDateShort(new Date("2024-06-30T23:30:00.000Z"), "Australia/Sydney")).toBe("01/07/2024")
    expect(fmtDateShort(new Date("2024-06-30T23:30:00.000Z"))).toBe("30/06/2024")
  })
  it("fmtDateShort stays day/month/year whatever APP_LOCALE is", () => {
    jest.isolateModules(() => {
      jest.doMock("@/lib/appConfig", () => ({ ...jest.requireActual("@/lib/appConfig"), APP_LOCALE: "en-US" }))
      const { fmtDateShort: short } = jest.requireActual("@/lib/formatting")
      expect(short(new Date("2024-07-01T00:00:00.000Z"))).toBe("01/07/2024")
    })
    jest.dontMock("@/lib/appConfig")
  })
  it("formatLongDate is the long style (locale pinned to en-AU)", () => {
    jest.isolateModules(() => {
      jest.doMock("@/lib/appConfig", () => ({ ...jest.requireActual("@/lib/appConfig"), APP_LOCALE: "en-AU" }))
      const { formatLongDate: long } = jest.requireActual("@/lib/formatting")
      expect(long(new Date("2024-07-01T00:00:00.000Z"))).toBe("1 July 2024")
    })
    jest.dontMock("@/lib/appConfig")
  })
})

describe("contactUsSentence (AUD-8-60)", () => {
  it("returns the sentence with the email", () => {
    expect(contactUsSentence(" office@church.test ")).toBe("Questions? Contact us at office@church.test")
  })
  it.each(["", "   ", null, undefined])("returns empty string for %p", (v) => {
    expect(contactUsSentence(v)).toBe("")
  })
})

describe("fmtAmountString (AUD-8-42)", () => {
  it("adds thousands separator", () => {
    expect(fmtAmountString("1234.56")).toBe("$1,234.56")
  })
  it.each([
    ["5", "$5.00"],
    ["0.00", "$0.00"],
    ["-5.00", "$5.00"],
    ["12.345", "$12.34"],
  ])("formats %p as %p (unsigned, 2dp)", (input, out) => {
    expect(fmtAmountString(input)).toBe(out)
  })
  it.each(["abc", "", "1,234"])("returns bad input %p unchanged", (input) => {
    expect(fmtAmountString(input)).toBe(input)
  })
})

describe("fmtAUD / fmtAUDAccounting currency config", () => {
  const ORIGINAL = { ...process.env }
  afterEach(() => {
    process.env = { ...ORIGINAL }
    jest.resetModules()
  })
  const load = (env: Record<string, string | undefined>) => {
    process.env = { ...ORIGINAL, ...env }
    jest.resetModules()
    return require("@/lib/formatting")
  }

  it("defaults to AUD/en-AU (byte-identical to today)", () => {
    const { fmtAUD, fmtAUDAccounting } = load({})
    expect(fmtAUD(1234.56)).toBe("$1,234.56")
    expect(fmtAUDAccounting(1234.56)).toBe("$1,234.56")
    expect(fmtAUDAccounting(-1234.56)).toBe("($1,234.56)")
    expect(fmtAUDAccounting(0)).toBe("$0.00")
    expect(fmtAUDAccounting(-0)).toBe("$0.00")
  })

  it("honours USD/en-US override", () => {
    const { fmtAUD, fmtAUDAccounting } = load({
      APP_CURRENCY: "USD",
      APP_LOCALE: "en-US",
    })
    expect(fmtAUD(1234.56)).toBe("$1,234.56")
    expect(fmtAUDAccounting(-1234.56)).toBe("($1,234.56)")
  })

  it("honours EUR/de-DE override (symbol + grouping follow locale)", () => {
    const { fmtAUD } = load({
      APP_CURRENCY: "EUR",
      APP_LOCALE: "de-DE",
    })
    // de-DE EUR formats as "1.234,56 €"
    expect(fmtAUD(1234.56)).toContain("€")
  })
})

describe("safeDobDate", () => {
  it.each(["2019-02-30", "2023-02-29", "2020-04-31", "2020-13-01"])("rejects the impossible date %s instead of rolling it over", (v) => {
    expect(safeDobDate(v)).toBeNull()
  })
  it("keeps the written calendar date when the value has a timezone offset", () => {
    expect(safeDobDate("2000-01-01T00:00:00+10:00")?.toISOString()).toBe("2000-01-01T00:00:00.000Z")
  })
  it("accepts a leap day", () => {
    expect(safeDobDate("2020-02-29")?.getUTCDate()).toBe(29)
  })
  it("parses a valid ISO date string", () => {
    const d = safeDobDate("1990-05-15")
    expect(d).toBeInstanceOf(Date)
    expect(d?.getUTCFullYear()).toBe(1990)
  })

  it("returns null for null / undefined / empty", () => {
    expect(safeDobDate(null)).toBeNull()
    expect(safeDobDate(undefined)).toBeNull()
    expect(safeDobDate("")).toBeNull()
  })

  it("returns null for a decryption-failure fallback string", () => {
    // safeDecrypt yields non-date text on a bad/rotated-away ciphertext; the
    // read paths must not surface an Invalid Date.
    expect(safeDobDate("[decryption error]")).toBeNull()
  })

  it("returns null for an impossible date", () => {
    expect(safeDobDate("2020-13-45")).toBeNull()
    expect(safeDobDate("not-a-date")).toBeNull()
  })
})

describe("safeDobDate (extra edges)", () => {
  it("accepts a leap day only in a leap year", () => {
    expect(safeDobDate("2024-02-29")?.toISOString()).toBe("2024-02-29T00:00:00.000Z")
    expect(safeDobDate("2025-02-29")).toBeNull()
  })
  it("returns midnight UTC for a plain date and for a timestamp's written date", () => {
    expect(safeDobDate("1990-05-15")?.toISOString()).toBe("1990-05-15T00:00:00.000Z")
    // UTC instant is 1990-05-16; the written date (15th) must win, not the instant.
    expect(safeDobDate("1990-05-15T23:30:00-05:00")?.toISOString()).toBe("1990-05-15T00:00:00.000Z")
  })
  it("falls back to native parsing for non-ISO-prefixed but parseable text", () => {
    // NOTE: no YYYY-MM-DD prefix, so the calendar roll-over check is skipped and the
    // text parses to *server-local* midnight — on an Australia/Sydney server the UTC
    // date is the 14th. Assert the local calendar date, which holds in any timezone.
    const d = safeDobDate("May 15, 1990")
    expect([d?.getFullYear(), d?.getMonth(), d?.getDate()]).toEqual([1990, 4, 15])
  })
})

describe("sessionDateFromTitle (extra edges)", () => {
  let errSpy: jest.SpyInstance
  beforeEach(() => {
    errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
  })
  afterEach(() => errSpy.mockRestore())

  it("returns UTC midnight for a leap day", () => {
    expect(sessionDateFromTitle("29-FEB-2024")?.toISOString()).toBe("2024-02-29T00:00:00.000Z")
  })
  it.each(["", "1-AUG-2025", "31-Aug-2025", "31-aug-2025", "31-AUG-25", " 31-AUG-2025", "31-AUG-2025 "])(
    "returns null and logs for malformed title %j",
    (t) => {
      expect(sessionDateFromTitle(t)).toBeNull()
      expect(errSpy).toHaveBeenCalledTimes(1)
    },
  )
  it("does not log on a valid title", () => {
    sessionDateFromTitle("31-AUG-2025")
    expect(errSpy).not.toHaveBeenCalled()
  })
  it.each(["31-FEB-2025", "29-FEB-2025", "31-APR-2025", "00-JAN-2025"])("rejects the impossible day %s instead of rolling it over", (t) => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {})
    expect(sessionDateFromTitle(t)).toBeNull()
    expect(errSpy).toHaveBeenCalled()
    errSpy.mockRestore()
  })
  it("accepts a leap day", () => {
    expect(sessionDateFromTitle("29-FEB-2024")?.toISOString()).toBe("2024-02-29T00:00:00.000Z")
  })
})

describe("maskEmail (extra edges)", () => {
  it("fully redacts empty, no-@ and leading-@ values", () => {
    expect(maskEmail("")).toBe("***")
    expect(maskEmail("no-at-sign")).toBe("***")
    expect(maskEmail("@x.com")).toBe("***")
  })
  it("keeps everything from the first @ onward", () => {
    expect(maskEmail("a@b@c.com")).toBe("a***@b@c.com")
  })
  it("never leaks the rest of the local part", () => {
    expect(maskEmail("secretname@example.com")).not.toContain("ecretname")
  })
})
