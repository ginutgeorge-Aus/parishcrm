/** @jest-environment node */
// crm/no-bare-action-state (eslint-rules/bareActionState.cjs): fixtures for what
// it flags and what it lets through. Same module eslint.config.mjs loads.
import { Linter } from "eslint"
const { rule } = require("../../eslint-rules/bareActionState.cjs") as { rule: import("eslint").Rule.RuleModule }
const tsParser = require(require.resolve("@typescript-eslint/parser", { paths: [require.resolve("eslint-config-next")] }))

/**
 * Run only crm/no-bare-action-state over `code`.
 * @param code TSX source text
 * @returns number of reports
 */
function count(code: string): number {
  const linter = new Linter({ cwd: process.cwd() })
  const msgs = linter.verify(
    code,
    [
      {
        files: ["**/*.tsx"],
        languageOptions: { parser: tsParser, parserOptions: { ecmaFeatures: { jsx: true } } },
        plugins: { crm: { rules: { "no-bare-action-state": rule } } },
        rules: { "crm/no-bare-action-state": "error" },
      },
    ],
    { filename: "fixture.tsx" },
  )
  const fatal = msgs.filter((m) => m.ruleId !== "crm/no-bare-action-state")
  if (fatal.length) throw new Error(fatal.map((m) => m.message).join("\n"))
  return msgs.length
}

describe("crm/no-bare-action-state", () => {
  it("flags useActionState with a defaultValue input", () => {
    expect(
      count(`import { useActionState } from "react"
function F() { const [s, a] = useActionState(act, undefined); return <form action={a}><input name="n" defaultValue="x" /></form> }`),
    ).toBe(1)
  })

  it("flags defaultChecked and React.useActionState", () => {
    expect(
      count(`import React from "react"
function F() { const [s, a] = React.useActionState(act, undefined); return <form action={a}><input type="checkbox" defaultChecked /></form> }`),
    ).toBe(1)
  })

  it("flags every call in the file", () => {
    expect(
      count(`function F() { useActionState(a, undefined); useActionState(b, undefined); return <input defaultValue="" /> }`),
    ).toBe(2)
  })

  it("passes when the file uses useKeepFormValues", () => {
    expect(
      count(`function F() { const [s, a, p, keep] = useKeepFormValues(act); return <form action={a}><input defaultValue={keep("n", "x")} /></form> }`),
    ).toBe(0)
  })

  it("passes when the file uses useRetainedForm", () => {
    expect(count(`function F() { useRetainedForm(act); return <input defaultValue="x" /> }`)).toBe(0)
  })

  it("passes useActionState with controlled inputs only", () => {
    expect(count(`function F() { useActionState(a, undefined); return <input value="x" onChange={() => {}} /> }`)).toBe(0)
  })

  it("passes defaultValue without useActionState", () => {
    expect(count(`function F() { return <input defaultValue="x" /> }`)).toBe(0)
  })
})
