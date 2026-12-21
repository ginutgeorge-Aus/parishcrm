import { render, screen, fireEvent, waitFor, act } from "@testing-library/react"
import { BadgeScanner } from "../BadgeScanner"

const refresh = jest.fn()
jest.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }))

const scanBadge = jest.fn()
jest.mock("@/lib/actions/sundaySchoolAttendance", () => ({ scanBadge: (...a: unknown[]) => scanBadge(...a) }))

type OnDecode = (text: string) => Promise<void>
let onDecode: OnDecode
const start = jest.fn()
const stop = jest.fn()
const clear = jest.fn()

jest.mock("html5-qrcode", () => ({
  Html5Qrcode: jest.fn().mockImplementation(() => ({ start, stop, clear })),
}))

async function openScanner() {
  render(<BadgeScanner classId={7} date="2026-12-13" />)
  fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
  await waitFor(() => expect(start).toHaveBeenCalled())
}

beforeEach(() => {
  jest.clearAllMocks()
  stop.mockResolvedValue(undefined)
  start.mockImplementation(async (_cam: unknown, _cfg: unknown, cb: OnDecode) => { onDecode = cb })
})

describe("BadgeScanner", () => {
  it("shows the camera error when the scanner fails to start", async () => {
    start.mockRejectedValue(new Error("denied"))
    render(<BadgeScanner classId={7} date="2026-12-13" />)
    fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not start the camera")
  })

  it("releases and clears the failed scanner when start() rejects", async () => {
    start.mockRejectedValue(new Error("denied"))
    render(<BadgeScanner classId={7} date="2026-12-13" />)
    fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
    await screen.findByRole("alert")
    expect(clear).toHaveBeenCalled()
  })

  it("marks a child present, shows the name and refreshes the roll", async () => {
    scanBadge.mockResolvedValue({ name: "Ada Lovelace", outcome: "marked", status: "PRESENT" })
    await openScanner()
    await act(async () => { await onDecode("ss1.5.sig") })
    expect(scanBadge).toHaveBeenCalledWith(7, "2026-12-13", "ss1.5.sig")
    expect(await screen.findByText("Ada Lovelace: marked present")).toBeInTheDocument()
    expect(refresh).toHaveBeenCalledTimes(1)
  })

  it("reports an already-marked child with the existing status", async () => {
    scanBadge.mockResolvedValue({ name: "Ada Lovelace", outcome: "already", status: "LATE" })
    await openScanner()
    await act(async () => { await onDecode("ss1.5.sig") })
    expect(await screen.findByText("Ada Lovelace: already marked late")).toBeInTheDocument()
  })

  it("shows the action error and does not refresh", async () => {
    scanBadge.mockResolvedValue({ error: "Not enrolled in this class." })
    await openScanner()
    await act(async () => { await onDecode("ss1.9.sig") })
    expect(await screen.findByText("Not enrolled in this class.")).toBeInTheDocument()
    expect(refresh).not.toHaveBeenCalled()
  })

  it("shows a generic error when the action throws", async () => {
    scanBadge.mockRejectedValue(new Error("boom"))
    await openScanner()
    await act(async () => { await onDecode("ss1.5.sig") })
    expect(await screen.findByText("Could not mark this child. Try again.")).toBeInTheDocument()
  })

  it("ignores a repeat decode of the same code within the debounce window", async () => {
    scanBadge.mockResolvedValue({ name: "Ada Lovelace", outcome: "marked", status: "PRESENT" })
    await openScanner()
    await act(async () => { await onDecode("ss1.5.sig") })
    await act(async () => { await onDecode("ss1.5.sig") })
    expect(scanBadge).toHaveBeenCalledTimes(1)
  })

  it("ignores a decode while a previous scan is still in flight", async () => {
    let resolve: (v: unknown) => void = () => {}
    scanBadge.mockReturnValue(new Promise((r) => { resolve = r }))
    await openScanner()
    let first: Promise<void> = Promise.resolve()
    act(() => { first = onDecode("ss1.5.sig") })
    await act(async () => { await onDecode("ss1.6.sig") })
    expect(scanBadge).toHaveBeenCalledTimes(1)
    await act(async () => { resolve({ error: "x" }); await first })
  })

  it("stops and clears the scanner when the dialog closes", async () => {
    await openScanner()
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => expect(stop).toHaveBeenCalled())
    await waitFor(() => expect(clear).toHaveBeenCalled())
  })

  it("stops a scanner that finished starting after the dialog was closed", async () => {
    let finish: () => void = () => {}
    start.mockImplementation(() => new Promise<void>((r) => { finish = r }))
    render(<BadgeScanner classId={7} date="2026-12-13" />)
    fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
    await waitFor(() => expect(start).toHaveBeenCalled())
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await act(async () => { finish() })
    await waitFor(() => expect(stop).toHaveBeenCalled())
    await waitFor(() => expect(clear).toHaveBeenCalled())
  })

  it("a stale close does not stop or clear the scanner of a reopened dialog", async () => {
    const scanners: { start: jest.Mock; stop: jest.Mock; clear: jest.Mock }[] = []
    // The first scanner's stop() stays pending until the reopened dialog's scanner is running.
    let finishFirstStop: () => void = () => {}
    const { Html5Qrcode } = jest.requireMock("html5-qrcode") as { Html5Qrcode: jest.Mock }
    Html5Qrcode.mockImplementation(() => {
      const stop = scanners.length === 0 ? jest.fn(() => new Promise<void>((r) => { finishFirstStop = r })) : jest.fn().mockResolvedValue(undefined)
      const sc = { start: jest.fn().mockResolvedValue(undefined), stop, clear: jest.fn() }
      scanners.push(sc)
      return sc
    })
    render(<BadgeScanner classId={7} date="2026-12-13" />)
    fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
    await waitFor(() => expect(scanners).toHaveLength(1))
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
    await waitFor(() => expect(scanners[0].stop).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole("button", { name: "Scan badges" }))
    await waitFor(() => expect(scanners).toHaveLength(2))
    await act(async () => { finishFirstStop(); await Promise.resolve() })
    // The old scanner's late clear() would wipe the reopened reader's DOM, so it is skipped.
    expect(scanners[0].clear).not.toHaveBeenCalled()
    expect(scanners[1].stop).not.toHaveBeenCalled()
    expect(scanners[1].clear).not.toHaveBeenCalled()
  })
})
