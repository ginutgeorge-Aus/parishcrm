/**
 * @jest-environment jsdom
 */
import { render, screen } from "@testing-library/react"
import { OrganiserHeader } from "@/components/organiser/OrganiserHeader"
import { CLASSES_HOME, organiserHome } from "@/lib/organiserHome"

jest.mock("@/lib/actions/session", () => ({ logout: jest.fn() }))
jest.mock("next/image", () => ({ __esModule: true, default: () => null }))

let mockPathname: string | null = null
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }))
afterEach(() => { mockPathname = null })

const eventsHome = organiserHome(new Set(["events", "sundaySchool"]))

it("shows the Events and Classes links by default", () => {
  render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "Events" })).toHaveAttribute("href", "/my-events")
  expect(screen.getByRole("link", { name: "Classes" })).toBeInTheDocument()
})

it("hides the Events link while the events feature is off", () => {
  render(<OrganiserHeader showEvents={false} home={eventsHome} />)
  expect(screen.queryByRole("link", { name: "Events" })).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Classes" })).toBeInTheDocument()
})

it("hides the Classes link while Sunday School is off", () => {
  render(<OrganiserHeader showClasses={false} home={eventsHome} />)
  expect(screen.queryByRole("link", { name: "Classes" })).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "Events" })).toBeInTheDocument()
})

it("brands as My Events linking to /my-events while Events is on", () => {
  render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "My Events" })).toHaveAttribute("href", "/my-events")
})

it("brands with the home resolved by the layout", () => {
  render(<OrganiserHeader showEvents={false} home={organiserHome(new Set(["sundaySchool"]))} />)
  expect(screen.getByRole("link", { name: "My Classes" })).toHaveAttribute("href", "/my-classes")
  expect(screen.queryByRole("link", { name: "My Events" })).not.toBeInTheDocument()
})

it("shows the Roster link by default and hides it when showRoster is false", () => {
  const { unmount } = render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "Roster" })).toHaveAttribute("href", "/my-roster")
  unmount()
  render(<OrganiserHeader showRoster={false} home={eventsHome} />)
  expect(screen.queryByRole("link", { name: "Roster" })).not.toBeInTheDocument()
})

it("shows only the Classes link for a teacher (no Events, no Groups)", () => {
  render(<OrganiserHeader showEvents={false} showGroups={false} home={CLASSES_HOME} />)
  expect(screen.getByRole("link", { name: "Classes" })).toHaveAttribute("href", "/my-classes")
  expect(screen.queryByRole("link", { name: "Events" })).not.toBeInTheDocument()
  expect(screen.queryByRole("link", { name: "Groups" })).not.toBeInTheDocument()
  expect(screen.getByRole("link", { name: "My Classes" })).toHaveAttribute("href", "/my-classes")
})

it("brands as My Roster linking to /my-roster on roster pages", () => {
  mockPathname = "/my-roster/5"
  render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "My Roster" })).toHaveAttribute("href", "/my-roster")
  expect(screen.queryByRole("link", { name: "My Events" })).not.toBeInTheDocument()
})

it("brands as My Groups on group pages", () => {
  mockPathname = "/my-groups"
  render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "My Groups" })).toHaveAttribute("href", "/my-groups")
})

it("does not treat a lookalike path as a roster page", () => {
  mockPathname = "/my-rosterx"
  render(<OrganiserHeader home={eventsHome} />)
  expect(screen.getByRole("link", { name: "My Events" })).toHaveAttribute("href", "/my-events")
})
