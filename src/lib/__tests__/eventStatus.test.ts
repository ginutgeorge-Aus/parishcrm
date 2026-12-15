import { eventStatus, slugFromTitle } from "@/lib/eventStatus"

describe("slugFromTitle", () => {
  it.each([
    ["Easter Service 2027", "easter-service-2027"],
    ["  Youth   Camp!!  ", "youth-camp"],
    ["Café & Quiz Night", "cafe-quiz-night"],
    ["---", ""],
    ["", ""],
    ["日本語", ""],
    ["A/B (test)", "a-b-test"],
  ])("%p -> %p", (title, slug) => expect(slugFromTitle(title)).toBe(slug))

  it("caps length at 60 with no trailing hyphen", () => {
    const slug = slugFromTitle("word ".repeat(30))
    expect(slug.length).toBeLessThanOrEqual(60)
    expect(slug.endsWith("-")).toBe(false)
  })

  it("always satisfies the server rule", () => {
    expect(slugFromTitle("Mixed CASE & symbols #9")).toMatch(/^[a-z0-9-]*$/)
  })
})

describe("eventStatus", () => {
  it("is Draft when not published, even if registration is closed", () => {
    expect(eventStatus({ isPublished: false, registrationClosed: false })).toBe("Draft")
    expect(eventStatus({ isPublished: false, registrationClosed: true })).toBe("Draft")
  })
  it("is Published when open", () => {
    expect(eventStatus({ isPublished: true, registrationClosed: false })).toBe("Published")
  })
  it("is Closed when published with registration closed", () => {
    expect(eventStatus({ isPublished: true, registrationClosed: true })).toBe("Closed")
  })
})
