import { findComponent } from "../reactTree"

const Leaf = (_p: { id: number }) => null
const Wrap = (_p: { children?: unknown; actions?: unknown }) => null

it("finds a component by reference and by name, in children and other props", () => {
  const tree = <Wrap><Wrap><Leaf id={1} /></Wrap></Wrap>
  expect(findComponent(tree, Leaf)?.props).toEqual({ id: 1 })
  expect(findComponent(tree, "Leaf")?.props).toEqual({ id: 1 })
  expect(findComponent(<Wrap actions={<Leaf id={2} />} />, "Leaf")?.props).toEqual({ id: 2 })
})

it("returns null when absent or for non-elements", () => {
  expect(findComponent(<Wrap />, Leaf)).toBeNull()
  expect(findComponent("text", Leaf)).toBeNull()
  expect(findComponent(null, Leaf)).toBeNull()
})

it("walks non-array iterables", () => {
  const set = new Set([<Leaf key="a" id={3} />])
  expect(findComponent(<Wrap>{set}</Wrap>, Leaf)?.props).toEqual({ id: 3 })
})

it("does not loop on cyclic props", () => {
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  expect(findComponent(<Wrap>{cyclic}</Wrap>, Leaf)).toBeNull()
})
