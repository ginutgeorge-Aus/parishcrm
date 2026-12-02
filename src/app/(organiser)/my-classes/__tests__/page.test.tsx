/** @jest-environment node */
import { renderToStaticMarkup } from "react-dom/server"

jest.mock("next/navigation", () => ({
  redirect: jest.fn((to: string) => { throw new Error(`NEXT_REDIRECT ${to}`) }),
}))
jest.mock("@/auth", () => ({ auth: jest.fn() }))
jest.mock("@/lib/prisma", () => ({ prisma: { sundaySchoolRollMarker: { findMany: jest.fn() } } }))

import MyClassesPage from "@/app/(organiser)/my-classes/page"
import { auth } from "@/auth"
import { prisma } from "@/lib/prisma"

const findMany = prisma.sundaySchoolRollMarker.findMany as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  findMany.mockResolvedValue([])
})

it.each(["TEACHER", "EVENT_ORGANISER", "ADMIN"])("lets a %s see their classes", async (role) => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "5", role } })
  expect(renderToStaticMarkup(await MyClassesPage())).toContain("My Classes")
  expect(findMany).toHaveBeenCalled()
})

it.each(["HEADMASTER", "VIEWER", "AUDITOR"])("bounces a %s to / without querying", async (role) => {
  ;(auth as jest.Mock).mockResolvedValue({ user: { id: "5", role } })
  await expect(MyClassesPage()).rejects.toThrow("NEXT_REDIRECT /")
  expect(findMany).not.toHaveBeenCalled()
})
